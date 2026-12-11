import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import {
	type IdentityProvider,
	IdentityUnavailable,
} from "../src/http/identity.ts";
import type { Hello } from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { TreeNode } from "../src/service/views.ts";
import { HttpTransport } from "../src/transport/http.ts";
import type { Agent } from "../src/types.ts";
import { until } from "./helpers.ts";
import {
	createHttpRig,
	startSession as httpStartSession,
	DEFAULT_OWNER as OWNER,
	type SseEvent,
} from "./http-harness.ts";

const BUNDLE = "export const answer = 42;\n".repeat(200);
const CSP =
	"default-src 'self'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";
const enc = encodeURIComponent;
const [PROJECTS, PER] = [2, 2];

let rig: Awaited<ReturnType<typeof createHttpRig>>;
let service: PulsarService;
let http: HttpTransport;
let base = "";
let extCaller: Caller;
let extAgent: Agent;
let tok = "";
let n = 0;
const pushes: { text: string }[] = [];
const interrupts: { requestId: string }[] = [];

const addAgent = (p: string) => {
	const i = n++;
	const harness = i % 2 ? "beta" : "alpha";
	return rig.seedAgent({
		harness,
		sessionId: `s${i}`,
		cwd: `/work/${p}`,
		project: p,
		branch: "main",
		tags: [`harness:${harness}`, `project:${p}`],
		name: `${harness}-${i}`,
		status: "idle",
		model: "gpt-5.5",
	});
};

const api = (p: string, init?: RequestInit) => rig.api(p, init);
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const body = async (p: string, init?: RequestInit): Promise<any> =>
	(await rig.json(p, init)).body;
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const post = (p: string, data: unknown) => rig.post<any>(p, data);
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const postAs = (p: string, data: unknown) => rig.postAs<any>(p, data);

function rawReq(path: string, headers: Record<string, string>) {
	return new Promise<{
		status: number;
		headers: Record<string, string | string[] | undefined>;
		body: Buffer;
	}>((ok, fail) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port: http.port, path, headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (d: Buffer) => chunks.push(d));
				res.on("end", () =>
					ok({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks),
					}),
				);
			},
		);
		req.on("error", fail).end();
	});
}

async function openEvents(lastEventId?: string) {
	const s = await rig.openSse({ lastEventId, waitForReady: false });
	const wait = async (pred: (e: SseEvent) => boolean) => {
		let found: SseEvent | undefined;
		await until(() => {
			found = s.events.find(pred);
			return Boolean(found);
		}, 2000);
		return found!;
	};
	return { ...s, wait };
}

async function withT(
	identity: IdentityProvider,
	fn: (url: string) => Promise<void>,
) {
	const t = new HttpTransport(service, {
		identity,
		owner: OWNER,
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: null,
	});
	await t.listen();
	try {
		await fn(`http://127.0.0.1:${t.port}`);
	} finally {
		await t.close();
	}
}

beforeAll(async () => {
	rig = await createHttpRig({
		prefix: "http",
		tempDir: true,
		service: (d) => {
			const web = join(d!, "web");
			mkdirSync(join(web, "_app"), { recursive: true });
			writeFileSync(
				join(web, "index.html"),
				"<!doctype html><title>pulsar</title>",
			);
			writeFileSync(join(web, "_app", "main.abc123.js"), BUNDLE);
			writeFileSync(
				join(web, "_app", "main.abc123.js.br"),
				brotliCompressSync(BUNDLE),
			);
			return {
				controls: {
					catalog: { home: () => join(d!, "home"), version: async () => null },
				},
			};
		},
		http: (d) => ({ webRoot: join(d!, "web"), hub: { coalesceMs: 40 } }),
	});
	({ service, http, base } = rig);
	for (let p = 0; p < PROJECTS; p++)
		for (let i = 0; i < PER; i++) addAgent(`p${String(p).padStart(2, "0")}`);
	const ext = rig.attachExtension(
		{ harness: "pi", project: "zz-ext", sessionId: "ext-1", role: "extension" },
		(ev, data, { id }) => {
			if (ev === "push") pushes.push(data as { text: string });
			if (ev === "interrupt") interrupts.push(data as { requestId: string });
			if (ev === "control") {
				const req = data as { requestId: string; kind: string };
				queueMicrotask(() =>
					service.controls.answer(id(), {
						requestId: req.requestId,
						result: "ok",
						...(req.kind === "commands"
							? {
									commands: [
										{
											name: "deploy",
											description: "Ship",
											source: "extension",
										},
									],
								}
							: {}),
					}),
				);
			}
		},
	);
	extCaller = ext.caller;
	extAgent = ext.agent;
	tok = (await rig.startSession()).token;
}, 20_000);

afterAll(() => rig.close());

describe("HTTP security, static serving, identity & sharing", () => {
	test("hello, CSRF/Origin/Host/413/404, CSP & brotli compression", async () => {
		const hb = (await (await fetch(`${base}/api/v1/hello`)).json()) as Hello;
		expect(hb).toMatchObject({
			machineId: service.machineId,
			machine: "studio",
			fedProtocol: [1, 1],
			you: { login: OWNER },
		});
		expect((await fetch(`${base}/api/v1/agents`)).status).toBe(403);
		const badOrig = await api("/agents", {
			headers: { Origin: "https://evil.example" },
		});
		expect([
			badOrig.status,
			badOrig.headers.get("access-control-allow-origin"),
		]).toEqual([403, null]);
		const goodOrig = await api("/agents?limit=1", {
			headers: { Origin: base },
		});
		expect([
			goodOrig.status,
			goodOrig.headers.get("access-control-allow-origin"),
		]).toEqual([200, base]);
		expect(
			(await rawReq("/api/v1/hello", { Host: "evil.example:80" })).status,
		).toBe(421);
		expect(
			(
				await api("/send", {
					method: "POST",
					body: JSON.stringify({
						to: "select:*",
						body: "x".repeat(3 * 1024 * 1024),
					}),
				})
			).status,
		).toBe(413);
		expect((await api("/nope")).status).toBe(404);

		const spa = await fetch(`${base}/`);
		expect([
			spa.headers.get("content-security-policy"),
			spa.headers.get("x-content-type-options"),
		]).toEqual([CSP, "nosniff"]);
		const host = `127.0.0.1:${http.port}`;
		expect(
			(await rawReq("/..%2F..%2Fetc%2Fpasswd", { Host: host })).body.toString(
				"utf8",
			),
		).not.toContain("root:");

		const br = await rawReq("/_app/main.abc123.js", {
			Host: host,
			"Accept-Encoding": "br",
		});
		expect([
			br.status,
			br.headers["content-encoding"],
			brotliDecompressSync(br.body).toString(),
			(
				await rawReq("/_app/main.abc123.js", {
					Host: host,
					"Accept-Encoding": "br",
					"If-None-Match": String(br.headers.etag),
				})
			).status,
		]).toEqual([200, "br", BUNDLE, 304]);
	});

	test("503 retry, forged header & shared session race", async () => {
		const h = { "X-Pulsar": "1" };
		let calls = 0;
		await withT(
			{
				identify: async () =>
					++calls === 1
						? Promise.reject(new IdentityUnavailable("slow"))
						: { login: OWNER, node: "laptop", nodeId: "dev" },
			},
			async (url) => {
				const r1 = await fetch(`${url}/api/v1/hello`, { headers: h });
				expect([
					r1.status,
					r1.headers.get("retry-after"),
					(await fetch(`${url}/api/v1/hello`, { headers: h })).status,
				]).toEqual([503, "2", 200]);
			},
		);
		expect(
			(
				await body("/hello", {
					headers: { "Tailscale-User-Login": "intruder@evil.example" },
				})
			).you.login,
		).toBe(OWNER);

		await withT(
			{
				identify: async () => ({
					login: "bob",
					node: "peer",
					nodeId: "other",
					sharedOperator: "test/bob",
				}),
			},
			async (origin) => {
				const set = (shared: boolean, revision: number) =>
					rig.json(`/agents/${extAgent.id}/sharing`, {
						method: "PUT",
						headers: { Authorization: `Bearer ${tok}` },
						body: JSON.stringify({ shared, revision }),
					});
				const hdrs = { "X-Pulsar": "1", "Content-Type": "application/json" };
				const peer = (p: string, init?: RequestInit) =>
					fetch(`${origin}${p}`, { headers: hdrs, ...init });
				try {
					expect((await set(true, 0)).body).toEqual({
						shared: true,
						revision: 1,
					});
					const auth = {
						...hdrs,
						Authorization: `Bearer ${(await httpStartSession(origin)).token}`,
					};
					expect([
						(await peer("/api/v1/events")).status,
						(
							await peer(`/api/v1/shared/${extAgent.id}/send`, {
								method: "POST",
								headers: auth,
								body: JSON.stringify({ body: "team", revision: 1 }),
							})
						).status,
					]).toEqual([403, 200]);

					const pending = service.approvals.ask(extCaller, {
						ref: "co-race",
						kind: "permission",
						tool: "test",
						input: { change: "race" },
						prompt: null,
						sessionRules: null,
						timeoutMs: 5000,
					});
					const pr = service.approvals.current(extAgent.id)!;
					const att = (await (
						await peer("/api/v1/attention", { headers: auth })
					).json()) as { items: { approval: { requestId: string } }[] };
					const decs = await Promise.all([
						peer(
							`/api/v1/approvals/${enc(att.items[0]!.approval.requestId)}/decide`,
							{
								method: "POST",
								headers: auth,
								body: JSON.stringify({
									decision: "allow-once",
									inputHash: pr.inputHash,
								}),
							},
						),
						fetch(
							`${base}/api/v1/shared/${extAgent.id}/approvals/${pr.requestId}`,
							{
								method: "POST",
								headers: { ...hdrs, Authorization: `Bearer ${tok}` },
								body: JSON.stringify({
									decision: "allow-once",
									inputHash: pr.inputHash,
									revision: 1,
								}),
							},
						),
					]);
					expect(
						(
							await Promise.all(
								decs.map(
									async (r) => ((await r.json()) as { won: boolean }).won,
								),
							)
						).sort(),
					).toEqual([false, true]);
					expect(await pending).toBeTruthy();

					await set(false, 1);
					expect(
						(
							await peer(`/api/v1/shared/${extAgent.id}/send`, {
								method: "POST",
								headers: auth,
								body: JSON.stringify({ body: "x", revision: 1 }),
							})
						).status,
					).toBe(403);
				} finally {
					await set(false, 2);
				}
			},
		);
	});
});

describe("pool views, app contract, send & SSE", () => {
	test("tree, held/attention, stop/commands, send drift, SSE & queue withdraw", async () => {
		const m = (await body("/tree")).items[0] as TreeNode;
		expect(m).toMatchObject({
			kind: "machine",
			label: "studio",
			childCount: PROJECTS + 1,
		});
		expect(
			(await body(`/tree/${enc(m.id)}/children?limit=1&sort=name`)).items[0]
				.label,
		).toBe("p00");

		const held = service.registry.get("alpha:s0")!;
		held.inbound = "hold";
		try {
			expect(
				(
					await body("/agents?selector=project%3Dp00&limit=50&sort=name")
				).items.find((a: { id: string }) => a.id === "alpha:s0").wake,
			).toBe("held");
		} finally {
			held.inbound = "accept";
		}

		const ny = service.registry.get("beta:s3")!;
		service.registry.setNeedsYou(ny.id, { reason: "approval", detail: "Bash" });
		try {
			expect(await body("/attention")).toMatchObject({
				total: 1,
				items: [{ kind: "approval", title: "Bash", agent: { id: ny.id } }],
			});
			expect(
				(await body("/agents?selector=needs%3Dyou")).items.map(
					(a: { id: string }) => a.id,
				),
			).toEqual([ny.id]);
		} finally {
			service.registry.setNeedsYou(ny.id, null);
		}

		const pending = postAs(`/agents/${enc(extAgent.id)}/stop`, {});
		await until(() => interrupts.length > 0);
		await service.handle(extCaller, "interrupt_result", {
			requestId: interrupts.shift()!.requestId,
			result: "interrupted",
		});
		expect((await pending).body).toEqual({
			agentId: extAgent.id,
			result: "interrupted",
			via: "extension",
		});
		expect((await post("/agents/alpha%3As0/stop", {})).status).toBe(401);

		const extEnc = enc(extAgent.id);
		expect(
			(await postAs(`/agents/${extEnc}/command`, { line: "/deploy now" })).body,
		).toMatchObject({
			result: "ok",
			via: "extension",
		});

		const mid = (
			await postAs("/send", {
				ids: [extAgent.id],
				body: "rebase on main",
				expectReply: true,
			})
		).body.message.id as string;
		expect(pushes.at(-1)!.text).toStartWith(
			`[human operator - ${OWNER}] rebase on main`,
		);

		const extra = addAgent("p01");
		const dry = await post("/send", {
			to: "select:project=p01",
			body: "x",
			dryRun: true,
		});
		expect(dry.body.count).toBe(PER + 1);
		service.registry.markGone(extra);
		expect(
			(
				await post("/send", {
					to: "select:project=p01",
					body: "x",
					resolveToken: dry.body.resolveToken,
				})
			).body.error.code,
		).toBe("drift");

		const s = await openEvents();
		const streamId = (await s.wait((e) => e.event === "ready")).data
			.streamId as string;
		expect(
			(
				await api(`/subscriptions/${streamId}`, {
					method: "PUT",
					body: JSON.stringify({ query: "status=busy", receipts: [mid] }),
				})
			).status,
		).toBe(200);
		await s.wait((e) => e.event === "receipts" && e.data.messageId === mid);
		service.registry.setStatus(service.registry.get("alpha:s0")!, "busy");
		await s.wait((e) => e.event === "query" && e.data.total === 1);
		s.close();
		service.registry.setStatus(service.registry.get("alpha:s0")!, "idle");

		const gap = await openEvents(`${http.hub.bootId}.nosuch.5`);
		await gap.wait((e) => e.event === "gap");
		gap.close();

		const qAg = addAgent("zz-queue");
		const other = await service.mailbox.send(
			service.registry.get("alpha:s0")!,
			{
				to: `agent:${qAg.id}`,
				body: "from alpha",
				priority: "normal",
				replyTo: null,
				expectReply: false,
			},
		);
		expect(
			(
				await post(
					`/agents/${enc(qAg.id)}/queue/${other.message.id}/withdraw`,
					{},
				)
			).status,
		).toBe(401);
		expect(
			(
				await postAs(
					`/agents/${enc(qAg.id)}/queue/${other.message.id}/withdraw`,
					{},
				)
			).body.receipt.state,
		).toBe("withdrawn");
	}, 20_000);
});
