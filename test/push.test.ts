import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { DRIVERS } from "../src/harnesses/index.ts";
import type { PushPayload } from "../src/http/wire.ts";
import {
	defaultPolicy,
	isQuiet,
	nextAllowed,
	normalizePolicy,
} from "../src/push/policy.ts";
import {
	allowedEndpoint,
	encryptPayload,
	generateVapidKeys,
	vapidAuthorization,
} from "../src/push/webpush.ts";
import type { RpcError } from "../src/rpc.ts";
import type { Caller, Principal } from "../src/service/caller.ts";
import { PushSettingsBody } from "../src/transport/http-schemas.ts";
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

	function setup(status = 201, now = Date.UTC(2026, 0, 1, 12)) {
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
					now: () => now,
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
		const advance = async (ms: number) => {
			await rig.service.push.queue.tick();
			now += ms;
			await rig.service.push.queue.tick();
		};
		const subscribe = (suffix: string) => {
			const endpoint = `${EP}/${suffix}`;
			rig.service.push.subscribe(user, {
				endpoint,
				keys: ua.keys,
				timeZone: "UTC",
			});
			return endpoint;
		};
		return { ...rig, sent, dir: rig.dir!, ua, dec, advance, subscribe };
	}

	test("approval & turn pushes: 0600 key, opaque topic, redaction & previews off", async () => {
		const { service, sent, dir, dec, advance, subscribe } = setup();
		expect(b(await service.push.publicKey(user)).length).toBe(65);
		if (process.platform !== "win32")
			expect(statSync(join(dir, "vapid.json")).mode & 0o777).toBe(0o600);
		subscribe("sub1");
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
		await advance(180_000);
		const ap = sent[0]!;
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
		await advance(180_000);
		expect(sent).toHaveLength(1);

		service.events.emit("notify", {
			kind: "failed",
			agentId: agent.id,
			at: Date.now() + 1,
			summary: { error: "API Error: 500 upstream" },
		});
		await advance(180_000);
		expect(sent).toHaveLength(2);
		expect(dec(sent[1]!).tag).toBe(`turn:${ref}`);
		expect(sent[1]!.headers.Topic).toBe(`t${ref}`);
		ac.abort();

		sent.length = 0;
		expect(
			service.push.settings(user, {
				endpoint: `${EP}/sub1`,
				previews: false,
				commandApprovals: true,
			}).previews,
		).toBe(false);
		void service.approvals.request(
			{ ...caller, closed: new AbortController().signal },
			{
				sessionId: "s1",
				promptId: "p2",
				tool: "Bash",
				input: { command: "deploy --prod" },
				suggestions: [],
				cwd: "/secret/project",
				transcriptPath: null,
			},
		);
		await advance(180_000);
		expect(dec(sent[0]!)).toMatchObject({
			kind: "approval",

			body: "An agent is waiting for your approval.",
		});
		expect(JSON.stringify(dec(sent[0]!))).not.toContain("deploy");
	});

	test("collects requests from each harness and expires the push before quiet hours", async () => {
		const rig = setup(201, Date.UTC(2026, 0, 1, 16, 56, 40));
		rig.subscribe("phone");
		for (const { id: harness } of DRIVERS) {
			const a = rig.seedAgent({ harness });
			rig.service.registry.setNeedsYou(a.id, {
				reason: "asked",
				detail: "question",
			});
		}
		await rig.advance(180_000);
		expect(rig.sent).toHaveLength(1);
		expect(rig.sent[0]!.headers.TTL).toBe("20");
		expect(rig.dec(rig.sent[0]!)).toMatchObject({
			kind: "approval",
			id: "operator-summary",
			badge: DRIVERS.length,
			title: `${DRIVERS.length} requests from ${DRIVERS.length} agents`,
			url: "/#/needs",
		});
	});
	test("migration preserves legacy choices and waits for the device time zone", async () => {
		const rig = setup();
		const ep = rig.subscribe("old");
		rig.store.run(
			"UPDATE push_subscriptions SET policy=NULL,zone_known=0,command_approvals=0,turns='errors' WHERE endpoint=?",
			ep,
		);
		const before = rig.service.push.settings(user, { endpoint: ep });
		expect(before.policy.categories).toMatchObject({
			commands: false,
			failed: true,
		});
		expect(before.policy.minutes).toBe(3);
		const agent = rig.seedAgent({});
		rig.service.registry.setNeedsYou(agent.id, {
			reason: "asked",
			detail: "question",
		});
		await rig.advance(180_000);
		expect(rig.sent).toHaveLength(0);
		rig.service.push.settings(user, { endpoint: ep, deviceZone: "UTC" });
		await rig.advance(0);
		expect(rig.sent).toHaveLength(1);
	});

	test("filters, HTTP drops & rate limit", async () => {
		const sh = setup();
		const endpoint = sh.subscribe("phone");
		const other = sh.subscribe("other");
		sh.service.push.settings(user, {
			endpoint: other,
			policy: { categories: { questions: false } },
		});
		const a = sh.seedAgent({ sessionId: "s1" }),
			b = sh.seedAgent({ sessionId: "s2" });
		sh.service.registry.setNeedsYou(a.id, {
			reason: "asked",
			detail: "question",
		});
		sh.service.registry.setNeedsYou(b.id, {
			reason: "approval",
			detail: "edit outside workspace",
		});
		await sh.advance(179_999);
		expect(sh.sent).toHaveLength(0);
		await sh.advance(1);
		await sh.service.push.queue.tick();
		expect(sh.sent.map((x) => [x.url, sh.dec(x).title])).toEqual([
			[endpoint, "2 requests from 2 agents"],
			[other, "Approval needed"],
		]);
		expect(sh.sent).toHaveLength(2);
		await sh.advance(180_000);
		expect(sh.sent).toHaveLength(2);
		expect(() =>
			sh.service.push.subscribe(user, {
				endpoint: "https://internal.example/hook",
				keys: browser().keys,
			}),
		).toThrow();
		for (const status of [410, 503]) {
			const s = setup(status);
			s.subscribe("status");
			const a = s.seedAgent({});
			s.service.registry.setNeedsYou(a.id, {
				reason: "asked",
				detail: "answer",
			});
			await s.advance(180_000);
			await s.advance(180_000);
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

	test("drops terminal, soft limit, push-subscribed, and stale failed pushes", async () => {
		const sh = setup();
		const ep = sh.subscribe("phone");
		sh.service.push.settings(user, {
			endpoint: ep,
			policy: {
				categories: {
					commands: false,
					failed: true,
					limit: true,
					security: true,
				},
			},
		});
		// Subscribing above emitted no push-subscribed security alert; soft limits and terminal waits are ignored.
		const a = sh.seedAgent({ harness: "antigravity", sessionId: "s-term" });
		sh.service.registry.setNeedsYou(a.id, {
			reason: "terminal",
			detail: "Review required",
		});
		sh.service.events.emit("limit", {
			harness: "claude",
			label: "5-hour",
			level: 80,
			usedPercent: 80,
			reached: false,
			resetsAt: null,
		});
		await sh.advance(180_000);
		expect(sh.sent).toHaveLength(0);

		// A queued failed notification is dropped if the agent resumes work before delivery.
		sh.service.events.emit("notify", {
			kind: "failed",
			agentId: a.id,
			at: 10,
			summary: { error: "timeout" },
		});
		sh.service.registry.setStatus(a, "busy");
		await sh.advance(180_000);
		expect(sh.sent).toHaveLength(0);

		// A reached limit pushes.
		sh.service.events.emit("limit", {
			harness: "claude",
			label: "5-hour",
			level: 100,
			usedPercent: 100,
			reached: true,
			resetsAt: null,
		});
		await sh.advance(180_000);
		expect(sh.sent.map((x) => sh.dec(x).kind)).toEqual(["limit"]);
	});
});

test("quiet hours use real minutes across daylight saving", () => {
	const p = {
		...defaultPolicy("America/New_York"),
		days: [6],
		start: "23:00",
		end: "02:30",
	};
	expect(
		new Date(nextAllowed(p, Date.parse("2026-03-08T06:00Z"))).toISOString(),
	).toBe("2026-03-08T07:00:00.000Z");
	expect(
		new Date(nextAllowed(p, Date.parse("2026-11-01T05:00Z"))).toISOString(),
	).toBe("2026-11-01T07:30:00.000Z");
});

test("delivery uses the selected local weekdays, including across weekends and overnight", () => {
	const p = defaultPolicy("America/Phoenix");
	const friday = Date.parse("2026-07-03T16:00Z");
	const close = friday + 8 * 3600000;
	expect(isQuiet(p, friday - 1)).toBe(true);
	expect(isQuiet(p, friday)).toBe(false);
	expect(isQuiet(p, close - 1)).toBe(false);
	expect(nextAllowed(p, close)).toBe(Date.parse("2026-07-06T16:00Z"));
	p.days = [5];
	expect(nextAllowed(p, close)).toBe(Date.parse("2026-07-04T16:00Z"));
	p.end = "22:00";
	p.start = "06:00";
	expect(isQuiet(p, Date.parse("2026-07-04T10:00Z"))).toBe(true);
	expect(isQuiet(p, Date.parse("2026-07-05T10:00Z"))).toBe(false);
	expect(isQuiet(p, Date.parse("2026-07-05T13:00Z"))).toBe(true);
});

test("legacy defaults switch to weekdays, custom schedules keep their delivery hours", () => {
	const old = {
		...defaultPolicy("UTC"),
		days: [],
		start: "09:00",
		end: "17:00",
	};
	expect(normalizePolicy(old)).toEqual(defaultPolicy("UTC"));
	const custom = { ...old, start: "19:00", end: "08:00", quiet: false };
	expect(normalizePolicy(custom)).toEqual({
		...custom,
		days: [0, 1, 2, 3, 4, 5, 6],
	});
	expect(normalizePolicy({ ...old, days: [3] })).toEqual({ ...old, days: [3] });
});

test("delivery days must contain distinct weekdays", () => {
	const valid = (days: number[]) =>
		PushSettingsBody.safeParse({ endpoint: "test", policy: { days } }).success;
	for (const d of [[], [-1], [7], [3, 3], [1.5]]) expect(valid(d)).toBe(false);
	expect(valid([0, 6])).toBe(true);
});
