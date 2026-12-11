import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Approval, PushPayload } from "../src/http/wire.ts";
import {
	allowedEndpoint,
	encryptPayload,
	generateVapidKeys,
	vapidAuthorization,
} from "../src/push/webpush.ts";
import type { RpcError } from "../src/rpc.ts";
import type { Caller, Principal } from "../src/service/caller.ts";
import { until } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { browser, decrypt } from "./push-crypto.ts";

const b = (s: string) => Buffer.from(s, "base64url");
const EP = "https://web.push.apple.com";
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

test("Web Push crypto: RFC 8291 vector, roundtrip, VAPID ES256 & endpoint allowlist", () => {
	const rfc = encryptPayload(
		{
			endpoint: "https://push.example.net/x",
			keys: {
				p256dh:
					"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
				auth: "BTBZMqHH6r4Tts7J_aSIgg",
			},
		},
		b("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"),
		{
			salt: b("DGv6ra1nlYgDCS1FRnbzlw"),
			asPrivate: b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
		},
	);
	expect(rfc.toString("base64url")).toBe(
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
	);

	const ua = browser();
	expect(
		decrypt(
			encryptPayload(
				{ endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: ua.keys },
				Buffer.from('{"kind":"approval"}'),
			),
			ua.priv,
			ua.auth,
		).toString(),
	).toBe('{"kind":"approval"}');

	const keys = generateVapidKeys();
	const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(
		vapidAuthorization(
			keys,
			`${EP}/abc?x=1`,
			"https://github.com/yocontra/pulsar",
			1_700_000_000_000,
		),
	)!;
	expect(m[4]).toBe(keys.publicKey);
	expect(JSON.parse(b(m[2]!).toString())).toEqual({
		aud: EP,
		exp: 1_700_000_000 + 12 * 3600,
		sub: "https://github.com/yocontra/pulsar",
	});
	const pub = b(keys.publicKey);
	const key = createPublicKey({
		key: {
			kty: "EC",
			crv: "P-256",
			x: pub.subarray(1, 33).toString("base64url"),
			y: pub.subarray(33).toString("base64url"),
		},
		format: "jwk",
	});
	expect(
		verify(
			"sha256",
			Buffer.from(`${m[1]}.${m[2]}`),
			{ key, dsaEncoding: "ieee-p1363" },
			b(m[3]!),
		),
	).toBe(true);

	for (const ok of [
		`${EP}/QO`,
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://updates.push.services.mozilla.com/wpush/v2/x",
	])
		expect(allowedEndpoint(ok)).toBe(true);
	for (const bad of [
		"http://web.push.apple.com/x",
		`${EP}:8443/x`,
		"https://evil.example/push.apple.com",
		"https://169.254.169.254/latest",
	])
		expect(allowedEndpoint(bad)).toBe(false);
});

describe("push service", () => {
	const user: Principal = { kind: "human", login: "me@x", node: "phone" };

	function setup(status = 201) {
		const sent: {
			url: string;
			headers: Record<string, string>;
			body: Uint8Array;
		}[] = [];
		const rig = createServiceRig({
			prefix: "push",
			tempDir: true,
			db: ":memory:",
			service: (dir) => ({
				approvals: { probe: () => null, answerable: () => true },
				push: {
					keyFile: join(dir!, "vapid.json"),
					send: async (url, init) => {
						sent.push({ url, headers: init.headers, body: init.body });
						return { status };
					},
				},
			}),
		});
		rig.service.push.start();
		cleanups.push(rig.close);
		const ua = browser();
		const dec = (item: { body: Uint8Array }) =>
			JSON.parse(
				decrypt(Buffer.from(item.body), ua.priv, ua.auth).toString(),
			) as PushPayload & { id?: string };
		const emitAp = (
			requestId: string,
			tool: string,
			input: Approval["input"],
			kind?: Approval["kind"],
		) =>
			rig.service.events.emit("approval", {
				approval: {
					requestId,
					tool,
					input,
					kind,
					agentId: "claude:s1",
					machine: "studio",
					inputHash: "0",
					cwd: null,
					branch: null,
					createdAt: 0,
					expiresAt: 0,
					state: "pending",
					sessionRules: null,
				},
			});
		return { service: rig.service, sent, dir: rig.dir!, ua, dec, emitAp };
	}

	test("approval & turn pushes: 0600 key, opaque topic, redaction & previews off", async () => {
		const { service, sent, dir, ua, dec, emitAp } = setup();
		expect(b(await service.push.publicKey(user)).length).toBe(65);
		if (process.platform !== "win32")
			expect(statSync(join(dir, "vapid.json")).mode & 0o777).toBe(0o600);
		service.push.subscribe(user, { endpoint: `${EP}/sub1`, keys: ua.keys });
		service.push.settings(user, {
			endpoint: `${EP}/sub1`,
			commandApprovals: true,
			turns: "notify",
		});
		const agent = service.registry.upsert({
			harness: "claude",
			sessionId: "s1",
			pid: null,
			cwd: "/secret/project",
			project: "secret",
			branch: "main",
			tags: [],
			meta: { harnessName: "grep privateworkspace", harnessNameSource: "auto" },
			registered: true,
		});
		const ac = new AbortController();
		const caller: Caller = {
			principal: { kind: "agent", agentId: agent.id },
			closed: ac.signal,
			emit() {},
		};
		void service.approvals.request(caller, {
			sessionId: "s1",
			promptId: "p",
			tool: "Bash",
			input: { command: "cat ~/.ssh/id_rsa" },
			suggestions: [],
			cwd: "/secret/project",
			transcriptPath: null,
		});
		const id = service.approvals.pendingFor(agent.id)[0]!.requestId;
		await until(() => sent.length >= 2);
		const ap = sent[1]!;
		const payload = dec(ap);
		expect(ap.headers["Content-Encoding"]).toBe("aes128gcm");
		expect(ap.headers.Urgency).toBe("high");
		expect(payload).toMatchObject({
			kind: "approval",
			id,
			badge: 1,
			title: "Approval needed",
			body: "Open Pulsar to review. · Claude Code",
		});
		expect(JSON.stringify(payload)).not.toMatch(/id_rsa|privateworkspace/);
		const ref = payload.tag!.slice("agent:".length);
		expect(ap.headers.Topic).toBe(ref);

		service.events.emit("notify", {
			kind: "finished",
			agentId: agent.id,
			at: Date.now(),
		});
		await until(() => sent.length >= 3);
		expect(dec(sent[2]!).tag).toBe(`turn:${ref}`);
		expect(sent[2]!.headers.Topic).toBe(`t${ref}`);
		ac.abort();

		sent.length = 0;
		expect(
			service.push.settings(user, {
				endpoint: `${EP}/sub1`,
				previews: false,
				commandApprovals: true,
			}).previews,
		).toBe(false);
		emitAp("r1", "Bash", { command: "deploy --prod" });
		await until(() => sent.length >= 1);
		expect(dec(sent[0]!)).toMatchObject({
			kind: "approval",
			id: "r1",
			body: "An agent is waiting for your approval.",
		});
		expect(JSON.stringify(dec(sent[0]!))).not.toContain("deploy");
	});

	test("filters, HTTP drops & rate limit", async () => {
		const sh = setup();
		const [silent, loud] = [`${EP}/silent`, `${EP}/loud`];
		for (const endpoint of [silent, loud])
			sh.service.push.subscribe(user, { endpoint, keys: sh.ua.keys });
		await until(() => sh.sent.length >= 1);
		sh.sent.length = 0;
		sh.service.push.settings(user, {
			endpoint: loud,
			commandApprovals: true,
			turns: "notify",
		});
		for (const [id, tool, input, kind] of [
			["shell", "Bash", {}],
			[
				"acp-exec",
				"Run",
				{ protocolKind: "execute", option: "once", arguments: {} },
			],
			[
				"acp-legacy",
				"Run",
				{ option: "once", arguments: { cmd: ["echo", "hi"] } },
			],
			[
				"acp-edit",
				"Edit",
				{ protocolKind: "edit", option: "once", arguments: {} },
			],
			["file", "Edit", {}],
			["question", "Bash", {}, "question"],
		] as const)
			sh.emitAp(id, tool, input, kind);
		await until(() => sh.sent.length >= 9);
		const byUrl = (u: string) =>
			sh.sent
				.filter((i) => i.url === u)
				.map((i) => sh.dec(i).id)
				.sort();
		expect(byUrl(loud)).toEqual([
			"acp-edit",
			"acp-exec",
			"acp-legacy",
			"file",
			"question",
			"shell",
		]);
		expect(byUrl(silent)).toEqual(["acp-edit", "file", "question"]);

		expect(() =>
			sh.service.push.subscribe(user, {
				endpoint: "https://internal.example/hook",
				keys: browser().keys,
			}),
		).toThrow();
		for (const status of [410, 503]) {
			const s = setup(status);
			s.service.push.subscribe(user, {
				endpoint: `${EP}/s${status}`,
				keys: browser().keys,
			});
			for (let i = 0; i < (status === 410 ? 1 : 25); i++)
				await s.service.push.notify({
					kind: "approval",
					id: `x${i}`,
					badge: 0,
				});
			expect(s.service.push.count()).toBe(status === 503 ? 1 : 0);
		}

		const flood = setup();
		let refused = 0;
		for (let i = 0; i < 60; i++) {
			try {
				flood.service.push.subscribe(user, {
					endpoint: `https://fcm.googleapis.com/fcm/send/b${i}`,
					keys: browser().keys,
				});
			} catch (e) {
				expect((e as RpcError).code).toBe("rate_limited");
				refused++;
			}
		}
		expect(refused).toBe(10);
	});
});
