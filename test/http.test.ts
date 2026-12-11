import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { join } from "node:path";
import {
	brotliCompressSync,
	brotliDecompressSync,
	gunzipSync,
	gzipSync,
} from "node:zlib";
import { HostedWrites } from "../src/hosted/writes.ts";
import { EventHub, type HubOptions } from "../src/http/events.ts";
import {
	type IdentityProvider,
	IdentityUnavailable,
	StaticIdentity,
} from "../src/http/identity.ts";
import type { Hello } from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { TreeNode } from "../src/service/views.ts";
import type { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import type { Agent } from "../src/types.ts";
import { until } from "./helpers.ts";
import {
	createHttpRig,
	startSession as httpStartSession,
	DEFAULT_OWNER as OWNER,
	type SseEvent,
} from "./http-harness.ts";

const PROJECTS = 20;
const PER_PROJECT = 100;
const TOTAL = PROJECTS * PER_PROJECT + 1;
const HARNESSES = ["alpha", "beta", "gamma", "delta"];
const BUNDLE = "export const answer = 42;\n".repeat(400);
const CSP =
	"default-src 'self'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";
const enc = encodeURIComponent;

let rig: Awaited<ReturnType<typeof createHttpRig>>;
let dir: string;
let store: Store;
let service: PulsarService;
let http: HttpTransport;
let base: string;
const pushes: Array<{ text: string }> = [];
const interrupts: Array<{ requestId: string }> = [];
const controls: Array<{ kind: string; line?: string }> = [];
let extCaller: Caller;
let extAgent: Agent;
let sessionToken = "";
let n = 0;

const project = (i: number) => `p${String(i).padStart(2, "0")}`;
function addAgent(p: string, harness = HARNESSES[n % HARNESSES.length]!) {
	const i = n++;
	return rig.seedAgent({
		harness,
		sessionId: `s${i}`,
		cwd: `/work/${p}`,
		project: p,
		branch: i % 3 === 0 ? "main" : `feat-${i % 7}`,
		tags: [
			`harness:${harness}`,
			`project:${p}`,
			...(i % 50 === 0 ? ["role:reviewer"] : []),
		],
		name: `${harness}-${i}`,
		status: "idle",
		model: i % 2 ? "claude-fable-5-2" : "gpt-5.5",
	});
}

const api = (path: string, init?: RequestInit) => rig.api(path, init);
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const json = (path: string, init?: RequestInit) => rig.json<any>(path, init);
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const post = (path: string, body: unknown) => rig.post<any>(path, body);
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const postAs = (path: string, body: unknown) => rig.postAs<any>(path, body);
const statusOf = async (path: string, init?: RequestInit) =>
	(await api(path, init)).status;
const errCode = async (res: Response) =>
	((await res.json()) as { error: { code: string } }).error.code;
const errCodeOf = (body: Record<string, unknown>) =>
	(body.error as { code: string }).code;

function rawReq(
	path: string,
	headers: Record<string, string>,
	opts: { port?: number; agent?: HttpAgent; localPorts?: number[] } = {},
) {
	return new Promise<{
		status: number;
		headers: Record<string, string | string[] | undefined>;
		body: Buffer;
	}>((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port: opts.port ?? http.port,
				path,
				headers,
				agent: opts.agent,
			},
			(res) => {
				if (opts.localPorts) opts.localPorts.push(req.socket?.localPort ?? 0);
				const chunks: Buffer[] = [];
				res.on("data", (d: Buffer) => chunks.push(d));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}
const rawFetch = (path: string, headers: Record<string, string>) =>
	rawReq(path, { Host: `127.0.0.1:${http.port}`, ...headers });

async function openEvents(lastEventId?: string) {
	const s = await rig.openSse({ lastEventId, waitForReady: false });
	const wait = async (pred: (e: SseEvent) => boolean, ms = 2000) => {
		let found: SseEvent | undefined;
		await until(() => {
			found = s.events.find(pred);
			return Boolean(found);
		}, ms);
		return found!;
	};
	return { ...s, wait };
}

async function withTransport(
	identity: IdentityProvider,
	fn: (url: string, port: number) => Promise<void>,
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
		await fn(`http://127.0.0.1:${t.port}`, t.port);
	} finally {
		await t.close();
	}
}

async function withHub(
	opts: HubOptions,
	fn: (
		hub: EventHub,
		readChunk: (timeoutMs?: number) => Promise<string | null>,
		first: string,
	) => Promise<void>,
) {
	const hub = new EventHub(service, opts);
	hub.start();
	try {
		const reader = hub.open(OWNER, null).getReader();
		const dec = new TextDecoder();
		const readChunk = async (timeoutMs?: number) => {
			const r = await (timeoutMs === undefined
				? reader.read()
				: Promise.race([
						reader.read(),
						new Promise<null>((done) =>
							setTimeout(() => done(null), timeoutMs),
						),
					]));
			return !r || r.done ? null : dec.decode(r.value);
		};
		await fn(hub, readChunk, (await readChunk()) ?? "");
		await reader.cancel();
	} finally {
		hub.stop();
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
			writeFileSync(join(web, "app.js"), "console.log(1)");
			writeFileSync(join(web, "_app", "main.abc123.js"), BUNDLE);
			writeFileSync(
				join(web, "_app", "main.abc123.js.br"),
				brotliCompressSync(BUNDLE),
			);
			writeFileSync(join(web, "_app", "main.abc123.js.gz"), gzipSync(BUNDLE));
			return {
				controls: {
					catalog: { home: () => join(d!, "home"), version: async () => null },
				},
			};
		},
		http: (d) => ({ webRoot: join(d!, "web"), hub: { coalesceMs: 40 } }),
	});
	({
		dir: dir!,
		store,
		service,
		http,
		base,
	} = rig as typeof rig & { dir: string });
	store.db.exec("BEGIN");
	try {
		for (let p = 0; p < PROJECTS; p++)
			for (let i = 0; i < PER_PROJECT; i++) addAgent(project(p));
		store.db.exec("COMMIT");
	} catch (err) {
		store.db.exec("ROLLBACK");
		throw err;
	}
	const ext = rig.attachExtension(
		{ harness: "pi", project: "zz-ext", sessionId: "ext-1", role: "extension" },
		(event, data, { id }) => {
			if (event === "push") pushes.push(data as { text: string });
			if (event === "interrupt") interrupts.push(data as { requestId: string });
			if (event === "control") {
				const req = data as { requestId: string; kind: string; line?: string };
				controls.push(req);
				queueMicrotask(() =>
					service.controls.answer(id(), {
						requestId: req.requestId,
						result: "ok",
						...(req.kind === "commands"
							? {
									commands: [
										{
											name: "deploy",
											description: "Ship it",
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
	sessionToken = (await rig.startSession()).token;
}, 20_000);

afterAll(() => rig.close());

describe("identity and browser checks", () => {
	test("hello needs only identity, carries metadata & served webBuild", async () => {
		const res = await fetch(`${base}/api/v1/hello`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Hello;
		expect(body).toMatchObject({
			machineId: service.machineId,
			machine: "studio",
			fedProtocol: [1, 1],
			appUrl: `http://127.0.0.1:${http.port}/`,
			you: { login: OWNER, node: "phone" },
			machines: 1,
			firstRun: false,
		});
		expect(typeof body.version).toBe("string");
		expect(body.agents).toBeGreaterThan(0);
		expect(body.features).toEqual(
			expect.arrayContaining(["send", "stop", "approvals"]),
		);

		const index = join(dir, "web", "index.html");
		const orig = "<!doctype html><title>pulsar</title>";
		const webBuild = async () =>
			((await (await fetch(`${base}/api/v1/hello`)).json()) as Hello).webBuild;
		expect(await webBuild()).toBeUndefined();
		try {
			writeFileSync(
				index,
				'<!doctype html><head><meta name="pulsar-build" content="0123456789ab"><title>pulsar</title>',
			);
			utimesSync(index, new Date(), new Date(Date.now() + 5_000));
			expect(await webBuild()).toBe("0123456789ab");
		} finally {
			writeFileSync(index, orig);
			utimesSync(index, new Date(), new Date(Date.now() + 10_000));
		}
		expect(await webBuild()).toBeUndefined();
	});

	test("browser/CORS/Host/413/404 security checks", async () => {
		const noHdr = await fetch(`${base}/api/v1/agents`);
		expect([noHdr.status, await errCode(noHdr)]).toEqual([
			403,
			"missing_header",
		]);
		for (const [path, init] of [
			["/api/v1/agents", { headers: { "X-Pulsar": "yes" } }],
			[
				"/api/v1/send",
				{
					method: "POST",
					headers: { "Content-Type": "text/plain" },
					body: JSON.stringify({ to: "select:*", body: "hi" }),
				},
			],
			[
				"/api/v1/agents",
				{ headers: { "X-Pulsar": "1", "Sec-Fetch-Site": "cross-site" } },
			],
			[
				"/api/v1/send",
				{ method: "OPTIONS", headers: { Origin: "https://evil.example" } },
			],
		] as [string, RequestInit][])
			expect((await fetch(`${base}${path}`, init)).status).toBe(403);

		const badOrigin = await api("/agents", {
			headers: { Origin: "https://evil.example" },
		});
		expect(badOrigin.status).toBe(403);
		expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();
		const good = await api("/agents?limit=1", { headers: { Origin: base } });
		expect([
			good.status,
			good.headers.get("access-control-allow-origin"),
		]).toEqual([200, base]);
		const pre = await fetch(`${base}/api/v1/send`, {
			method: "OPTIONS",
			headers: {
				Origin: `http://localhost:${http.port}`,
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers": "x-pulsar, content-type",
			},
		});
		expect(pre.status).toBe(204);
		expect(pre.headers.get("access-control-allow-headers")).toContain(
			"X-Pulsar",
		);

		expect(
			(await rawReq("/api/v1/hello", { Host: "evil.example:80" })).status,
		).toBe(421);
		expect(
			(await rawReq("/api/v1/hello", { Host: `localhost:${http.port}` }))
				.status,
		).toBe(200);

		const big = await api("/send", {
			method: "POST",
			body: JSON.stringify({
				to: "select:*",
				body: "x".repeat(3 * 1024 * 1024),
			}),
		});
		expect([big.status, await errCode(big)]).toEqual([413, "too_large"]);
		const nope = await json("/nope");
		expect([nope.status, errCodeOf(nope.body)]).toEqual([404, "not_found"]);
	});

	test("security headers, static SPA, traversal, precompression, ETag, cache policy & QR", async () => {
		for (const res of [
			await api("/agents?limit=1"),
			await fetch(`${base}/`),
			await fetch(`${base}/api/v1/agents`),
		]) {
			expect(res.headers.get("content-security-policy")).toBe(CSP);
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("referrer-policy")).toBe("no-referrer");
		}
		expect((await api("/agents?limit=1")).headers.get("cache-control")).toBe(
			"no-store",
		);

		const index = await fetch(`${base}/`);
		expect(index.headers.get("content-type")).toContain("text/html");
		expect(await index.text()).toContain("<title>pulsar</title>");
		expect(
			(await fetch(`${base}/app.js`)).headers.get("content-type"),
		).toContain("text/javascript");
		expect(await (await fetch(`${base}/agents/some-id`)).text()).toContain(
			"<title>",
		);
		expect((await fetch(`${base}/missing.js`)).status).toBe(404);
		expect(
			(await rawFetch("/..%2F..%2Fetc%2Fpasswd", {})).body.toString("utf8"),
		).not.toContain("root:");

		const path = "/_app/main.abc123.js";
		const br = await rawFetch(path, { "Accept-Encoding": "gzip, deflate, br" });
		expect([
			br.status,
			br.headers["content-encoding"],
			br.headers.vary,
			Number(br.headers["content-length"]),
			br.headers["cache-control"],
			br.headers["x-content-type-options"],
		]).toEqual([
			200,
			"br",
			"Accept-Encoding",
			br.body.length,
			"public, max-age=31536000, immutable",
			"nosniff",
		]);
		expect(brotliDecompressSync(br.body).toString()).toBe(BUNDLE);
		expect(
			(await rawFetch(path, { "Accept-Encoding": "gzip" })).headers[
				"content-encoding"
			],
		).toBe("gzip");
		const plain = await rawFetch(path, {});
		expect(plain.headers["content-encoding"]).toBeUndefined();
		expect(plain.body.toString()).toBe(BUNDLE);
		const again = await rawFetch(path, {
			"Accept-Encoding": "br",
			"If-None-Match": String(br.headers.etag),
		});
		expect([
			again.status,
			again.body.length,
			again.headers["cache-control"],
		]).toEqual([304, 0, "public, max-age=31536000, immutable"]);
		for (const p of ["/", "/agents/x", "/app.js", "/_app/gone.js"])
			expect((await rawFetch(p, {})).headers["cache-control"]).toBe("no-cache");

		const qr = await api("/qr");
		expect(qr.headers.get("content-type")).toContain("image/svg+xml");
		expect(await qr.text()).toContain("<svg");
		expect(
			(
				await fetch(`${base}/api/v1/qr`, {
					headers: { "Sec-Fetch-Site": "same-origin" },
				})
			).status,
		).toBe(200);
	});
});

describe("identity from the connection only", () => {
	test("non-owner, null identity, 503 unavailable, ignored headers & bad bind hosts", async () => {
		await withTransport(
			new StaticIdentity("intruder@evil.example", "laptop"),
			async (url) => {
				for (const path of ["/api/v1/hello", "/api/v1/agents", "/"]) {
					const res = await fetch(`${url}${path}`, {
						headers: {
							"X-Pulsar": "1",
							"Tailscale-User-Login": OWNER,
							"Tailscale-User-Name": "Me",
							"X-Forwarded-For": "100.64.0.1",
						},
					});
					expect(res.status).toBe(403);
					if (path !== "/") expect(await errCode(res)).toBe("not_owner");
				}
			},
		);

		await withTransport({ identify: async () => null }, async (url) => {
			expect((await fetch(`${url}/api/v1/hello`)).status).toBe(403);
		});

		let calls = 0;
		await withTransport(
			{
				identify: async () => {
					if (++calls === 1)
						throw new IdentityUnavailable("tailscaled is slow");
					return { login: OWNER, node: "laptop", nodeId: "dev" };
				},
			},
			async (url) => {
				const first = await fetch(`${url}/api/v1/hello`, {
					headers: { "X-Pulsar": "1" },
				});
				expect([
					first.status,
					first.headers.get("retry-after"),
					await errCode(first),
				]).toEqual([503, "2", "identity_unavailable"]);
				expect(
					(await fetch(`${url}/api/v1/hello`, { headers: { "X-Pulsar": "1" } }))
						.status,
				).toBe(200);
			},
		);

		const r = await json("/hello", {
			headers: {
				"Tailscale-User-Login": "intruder@evil.example",
				"Tailscale-User-Name": "x",
			},
		});
		expect(r.body.you).toEqual({ login: OWNER, node: "phone", name: OWNER });

		for (const host of ["0.0.0.0", "::", "192.168.1.9"])
			expect(
				() =>
					new HttpTransport(service, {
						identity: new StaticIdentity(OWNER),
						owner: OWNER,
						hosts: [host],
						port: 0,
					}),
			).toThrow();
	});

	test("keep-alive connection re-checks failed or unconfirmed whois", async () => {
		for (const mode of ["failed", "stale"] as const) {
			let calls = 0;
			await withTransport(
				mode === "failed"
					? {
							identify: async () =>
								++calls === 1
									? null
									: { login: OWNER, node: "phone", nodeId: "n" },
						}
					: {
							identify: async () => {
								calls++;
								return { login: OWNER, node: "phone", nodeId: "n" };
							},
							confirmed: () => calls >= 2,
						},
				async (_url, port) => {
					const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 }),
						localPorts: number[] = [];
					try {
						const hit = () =>
							rawReq(
								"/api/v1/hello",
								{ "X-Pulsar": "1" },
								{ port, agent, localPorts },
							);
						expect((await hit()).status).toBe(mode === "failed" ? 403 : 200);
						expect((await hit()).status).toBe(200);
						if (mode === "stale") expect((await hit()).status).toBe(200);
						expect(new Set(localPorts).size).toBe(1);
						expect(calls).toBe(2);
					} finally {
						agent.destroy();
					}
				},
			);
		}
	});

	test("an independent operator can discover and direct only a shared session", async () => {
		await withTransport(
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
					json(`/agents/${extAgent.id}/sharing`, {
						method: "PUT",
						headers: { Authorization: `Bearer ${sessionToken}` },
						body: JSON.stringify({ shared, revision }),
					});
				const headers = { "X-Pulsar": "1", "Content-Type": "application/json" };
				const peer = (path: string, init?: RequestInit) =>
					fetch(`${origin}${path}`, { headers, ...init });
				try {
					expect((await set(true, 0)).body).toEqual({
						shared: true,
						revision: 1,
					});
					expect(
						(
							(await (await peer("/api/v1/shared")).json()) as {
								sessions: { id: string }[];
							}
						).sessions.map((s) => s.id),
					).toEqual([extAgent.id]);
					const listed = (await (await peer("/api/v1/agents")).json()) as {
						items: { id: string; name: string }[];
					};
					expect(listed.items.map((r) => r.name)).toEqual([extAgent.name]);
					expect(
						(await peer(`/api/v1/agents/${enc(listed.items[0]!.id)}`)).ok,
					).toBe(true);
					expect((await peer("/api/v1/sessions/saved")).status).toBe(403);

					const authHeaders = {
						...headers,
						Authorization: `Bearer ${(await httpStartSession(origin)).token}`,
					};
					const snap = (await (await peer("/api/v1/hello")).json()) as {
						agents: number;
						sharedAccess: boolean;
						features: string[];
					};
					expect(snap).toMatchObject({ agents: 1, sharedAccess: true });
					expect(snap.features).not.toContain("events");
					expect((await peer("/api/v1/events")).status).toBe(403);
					expect(
						(
							await peer("/api/v1/agents/private/transcript", {
								headers: authHeaders,
							})
						).status,
					).toBe(404);

					const nativeSend = () =>
						peer("/api/v1/send", {
							method: "POST",
							headers: authHeaders,
							body: JSON.stringify({
								ids: [listed.items[0]!.id],
								body: "native",
							}),
						});
					const sharedSend = (revision: number) =>
						peer(`/api/v1/shared/${extAgent.id}/send`, {
							method: "POST",
							headers: authHeaders,
							body: JSON.stringify({ body: "team test", revision }),
						});
					expect((await nativeSend()).ok).toBe(true);
					expect((await sharedSend(1)).status).toBe(200);

					const pending = service.approvals.ask(extCaller, {
						ref: "co-owner-race",
						kind: "permission",
						tool: "test",
						input: { change: "race" },
						prompt: null,
						sessionRules: null,
						timeoutMs: 5000,
					});
					const prompt = service.approvals.current(extAgent.id)!;
					const att = (await (
						await peer("/api/v1/attention", { headers: authHeaders })
					).json()) as { items: { approval: { requestId: string } }[] };
					const decisions = await Promise.all([
						peer(
							`/api/v1/approvals/${enc(att.items[0]!.approval.requestId)}/decide`,
							{
								method: "POST",
								headers: authHeaders,
								body: JSON.stringify({
									decision: "allow-once",
									inputHash: prompt.inputHash,
								}),
							},
						),
						fetch(
							`${base}/api/v1/shared/${extAgent.id}/approvals/${prompt.requestId}`,
							{
								method: "POST",
								headers: {
									...headers,
									Authorization: `Bearer ${sessionToken}`,
								},
								body: JSON.stringify({
									decision: "allow-once",
									inputHash: prompt.inputHash,
									revision: 1,
								}),
							},
						),
					]);
					expect(decisions.every((r) => r.ok)).toBe(true);
					expect(
						(
							await Promise.all(
								decisions.map(
									async (r) => ((await r.json()) as { won: boolean }).won,
								),
							)
						).sort(),
					).toEqual([false, true]);
					expect(await pending).toBeTruthy();

					const presence = service.approvals.presenceCard(extCaller, extAgent, {
						title: "Machine setting",
						message: "Change mesh membership?",
						input: {},
						timeoutMs: 5000,
					});
					try {
						expect(
							await (
								await peer(
									`/api/v1/shared/${extAgent.id}/approvals?revision=1`,
									{
										headers: authHeaders,
									},
								)
							).text(),
						).not.toContain(presence.id);
						expect(
							(
								await peer(
									`/api/v1/shared/${extAgent.id}/approvals/${presence.id}`,
									{
										method: "POST",
										headers: authHeaders,
										body: JSON.stringify({
											decision: "allow-once",
											inputHash: prompt.inputHash,
											revision: 1,
										}),
									},
								)
							).status,
						).toBe(404);
					} finally {
						service.approvals.endPresence(presence.id, false, "test");
						await presence.result;
					}

					expect(
						(
							await peer(`/api/v1/shared/${extAgent.id}/act`, {
								method: "POST",
								headers: authHeaders,
								body: JSON.stringify({
									op: "agents.launch",
									params: {},
									revision: 1,
								}),
							})
						).status,
					).toBe(403);
					expect((await set(false, 1)).status).toBe(200);
					expect((await sharedSend(1)).status).toBe(403);
					expect((await set(true, 2)).status).toBe(200);
					expect((await nativeSend()).status).toBe(404);
					expect((await sharedSend(1)).status).toBe(404);
				} finally {
					await set(false, 3);
				}
			},
		);
	});
});

describe("pool views on 2,000 agents", () => {
	test("tree, children, expand, filter, selectors, sort & bad 400s", async () => {
		const t0 = performance.now();
		const tree = await json("/tree");
		expect(performance.now() - t0).toBeLessThan(2500);
		expect(tree.body.total).toBe(1);
		const m = tree.body.items[0] as TreeNode;
		expect(m).toMatchObject({
			kind: "machine",
			label: "studio",
			machineId: service.machineId,
			link: "local",
			childCount: PROJECTS + 1,
			selector: "machine=studio",
			rollup: {
				agents: TOTAL,
				needsYou: 0,
				busy: 0,
				idle: TOTAL - 1,
				unknown: 1,
				offline: 0,
			},
		});

		const first = await json(`/tree/${enc(m.id)}/children?limit=5&sort=name`);
		expect(first.body.total).toBe(PROJECTS + 1);
		expect(first.body.items.map((i: TreeNode) => i.label)).toEqual([
			"p00",
			"p01",
			"p02",
			"p03",
			"p04",
		]);
		expect(first.body.items[0].rollup.agents).toBe(PER_PROJECT);
		expect(first.body.items[0].selector).toBe("machine=studio project=p00");
		const second = await json(
			`/tree/${enc(m.id)}/children?limit=5&sort=name&cursor=${first.body.nextCursor}`,
		);
		expect(second.body.items[0].label).toBe("p05");
		const agents = await json(
			`/tree/${enc(first.body.items[0].id)}/children?limit=60&sort=name`,
		);
		expect([
			agents.body.total,
			agents.body.items.length,
			agents.body.items[0].kind,
			agents.body.items[0].agent.project,
		]).toEqual([PER_PROJECT, 60, "agent", "p00"]);
		expect(agents.body.items[0].selector).toBe(
			`id=${agents.body.items[0].agent.id}`,
		);
		expect(agents.body.nextCursor).not.toBeNull();

		expect(tree.body.expanded).toBeUndefined();
		const p00 = `${m.id}/p:p00`;
		const expDef = await json("/tree?expand=default");
		expect(Object.keys(expDef.body.expanded)).toEqual([m.id]);
		expect(expDef.body.expanded[m.id].items).toHaveLength(PROJECTS + 1);
		const named = await json(`/tree?expand=${enc(`${p00},zz`)}`);
		expect(named.body.expanded).toEqual({
			[p00]: (await json(`/tree/${enc(p00)}/children`)).body,
		});

		const proj = await json(
			"/tree?group=projects&filter=harness%3Dalpha&limit=500&sort=name",
		);
		expect(proj.body.total).toBe(PROJECTS);
		expect(proj.body.items[0]).toMatchObject({
			selector: "project=p00",
			rollup: { agents: PER_PROJECT / 4 },
		});
		expect(
			(
				await json(
					`/tree/${enc(proj.body.items[0].id)}/children?filter=harness%3Dalpha`,
				)
			).body.items,
		).toMatchObject([{ kind: "machine", childCount: PER_PROJECT / 4 }]);

		for (const path of [
			"/tree/zz/children",
			"/agents?cursor=bogus",
			"/agents?limit=0",
			"/tree?group=planets",
			"/tree?sort=sideways",
		])
			expect(await statusOf(path)).toBe(400);
	});

	test("compression, agents paging/wake, facets, search, recent & needs-you", async () => {
		const plain = await api("/agents?limit=200", {
			headers: { "Accept-Encoding": "identity" },
		});
		const text = await plain.text();
		expect(plain.headers.get("content-encoding")).toBeNull();
		for (const encName of ["br", "gzip"] as const) {
			const res = await fetch(`${base}/api/v1/agents?limit=200`, {
				headers: { "X-Pulsar": "1", "Accept-Encoding": encName },
				decompress: false,
			} as RequestInit);
			expect(res.headers.get("content-encoding")).toBe(encName);
			expect(res.headers.get("vary")).toContain("Accept-Encoding");
			const raw = Buffer.from(await res.arrayBuffer());
			expect(raw.length).toBeLessThan(text.length / 3);
			expect(
				(encName === "br"
					? brotliDecompressSync(raw)
					: gunzipSync(raw)
				).toString("utf8"),
			).toBe(text);
		}
		const small = await fetch(`${base}/api/v1/hello`, {
			headers: { "X-Pulsar": "1", "Accept-Encoding": "br" },
			decompress: false,
		} as RequestInit);
		expect(small.headers.get("content-encoding")).toBeNull();

		const held = service.registry.get("alpha:s0")!;
		held.inbound = "hold";
		const refusing = service.registry.get("beta:s1")!;
		refusing.inbound = "refuse";
		try {
			const t0 = performance.now();
			const one = await json(
				"/agents?selector=project%3Dp00&limit=60&sort=name",
			);
			expect(performance.now() - t0).toBeLessThan(2500);
			const two = await json(
				`/agents?selector=project%3Dp00&limit=60&sort=name&cursor=${one.body.nextCursor}`,
			);
			const all = [...one.body.items, ...two.body.items];
			expect([
				one.body.total,
				one.body.machines,
				one.body.totals["inbox-only"] > 0,
				all.length,
				two.body.nextCursor,
				new Set(all.map((a) => a.id)).size,
			]).toEqual([PER_PROJECT, 1, true, PER_PROJECT, null, PER_PROJECT]);
			const byId = new Map(all.map((a) => [a.id, a]));
			expect([
				byId.get("alpha:s0").wake,
				byId.get("beta:s1").wake,
				byId.get("gamma:s2").wake,
				byId.get("gamma:s2").address,
			]).toEqual([
				"held",
				"refuses",
				"inbox-only",
				`${service.machineId}/gamma:s2`,
			]);
			expect(
				(await json(`/agents?selector=${extAgent.id}`)).body.items[0].wake,
			).toBe("wakes");
			expect((await json("/agents?limit=1")).body.total).toBe(TOTAL);
		} finally {
			held.inbound = "accept";
			refusing.inbound = "accept";
		}

		const top5 = await json(
			"/facets?selector=project%3Dp03%20harness%3Dalpha&facet=project&top=5",
		);
		expect([top5.body.total, top5.body.values.length, top5.body.more]).toEqual([
			PER_PROJECT / 4,
			5,
			PROJECTS - 5,
		]);
		expect(
			(
				await json("/facets?selector=project%3Dp03&facet=project&q=p1")
			).body.values.map((v: { value: string }) => v.value),
		).toContain("p10");
		const every = await json("/facets?selector=project%3Dp03");
		expect(
			every.body.facets.harness.values.map((v: { count: number }) => v.count),
		).toEqual([25, 25, 25, 25]);
		expect(every.body.facets.role.values[0]).toMatchObject({
			value: "reviewer",
			count: 2,
		});

		const sr = await json("/search?q=p1");
		expect([sr.body.projects.length, sr.body.projects[0].agents]).toEqual([
			5,
			PER_PROJECT,
		]);
		expect(sr.body.tags.length).toBeLessThanOrEqual(5);
		expect((await json("/search?q=stud")).body.machines).toEqual([
			expect.objectContaining({ name: "studio", agents: TOTAL }),
		]);
		expect((await json("/search?q=")).body.agents).toEqual([]);
		expect((await json("/recent?limit=3")).body.items).toHaveLength(3);

		const agent = service.registry.get("delta:s3")!;
		service.registry.setNeedsYou(agent.id, {
			reason: "approval",
			detail: "Bash",
		});
		try {
			expect((await json("/attention")).body).toMatchObject({
				total: 1,
				items: [
					{
						kind: "approval",
						title: "Bash",
						agent: { id: agent.id, state: "needs-you" },
					},
				],
			});
			const tagged = await json("/agents?selector=needs%3Dyou");
			expect(tagged.body.items.map((a: { id: string }) => a.id)).toEqual([
				agent.id,
			]);
			expect(tagged.body.items[0].tags).toContain("needs:you");
			expect((await json("/tree")).body.items[0].rollup).toMatchObject({
				needsYou: 1,
				idle: TOTAL - 2,
				unknown: 1,
			});
			expect(agent.tags).not.toContain("needs:you");
		} finally {
			service.registry.setNeedsYou(agent.id, null);
		}
		expect((await json("/attention")).body.total).toBe(0);
	});
});

describe("app contract & send as the user", () => {
	test("hosted summaries & passkey-gated idempotent writes", async () => {
		const observation = spyOn(service.hosted, "observe").mockResolvedValue([
			{
				provider: "copilot",
				state: "ready",
				observedAt: Date.now(),
				detail: null,
				tasks: [
					{
						id: "cloud-1",
						title: "Fixture",
						status: "queued",
						context: null,
						url: null,
						updatedAt: null,
					},
				],
			},
		]);
		let submitted = 0;
		const writes = new HostedWrites(store, async () => async () => {
			submitted++;
			return { state: "accepted", id: "cloud-2" };
		});
		const params = {
			provider: "copilot",
			action: "create",
			nonce: crypto.randomUUID(),
			prompt: "Fixture",
			repo: "example/repo",
		};
		service.acting.unregister("hosted.write");
		const unreg = service.acting.register("hosted.write", ({ user, params }) =>
			writes.run(user.login, params),
		);
		try {
			expect((await json("/hosted")).body).toMatchObject({
				tasks: [{ provider: "copilot", id: "cloud-1" }],
			});
			expect((await post("/hosted", { params })).status).toBe(401);
			expect(submitted).toBe(0);
			const accepted = { state: "accepted", id: "cloud-2" };
			expect((await postAs("/hosted", { params })).body).toEqual(accepted);
			expect((await postAs("/hosted", { params })).body).toEqual(accepted);
			expect(submitted).toBe(1);
		} finally {
			observation.mockRestore();
			unreg();
		}
	});

	test("agent lookup, attention priority sort, approvals validation & dryRun breakdown", async () => {
		const one = await json(`/agents/${enc(extAgent.id)}`);
		expect(one.body).toMatchObject({ id: extAgent.id, wake: "wakes" });
		expect(typeof one.body.stateSince).toBe("number");
		expect(await statusOf("/agents/pi%3Anobody")).toBe(404);
		expect((await post("/approvals/x/decide", {})).status).toBe(400);

		const ids = ["gamma:s10", "delta:s11", "alpha:s12"];
		const realNow = Date.now;
		let now = realNow();
		Date.now = () => now;
		try {
			service.registry.setNeedsYou(ids[0]!, {
				reason: "approval",
				detail: null,
			});
			now += 10;
			service.registry.setNeedsYou(ids[1]!, { reason: "asked", detail: "q?" });
			now += 10;
			service.registry.setNeedsYou(ids[2]!, {
				reason: "approval",
				detail: null,
			});
		} finally {
			Date.now = realNow;
		}
		try {
			expect(
				(await json("/attention")).body.items.map(
					(i: { agent: { id: string } }) => i.agent.id,
				),
			).toEqual([ids[2]!, ids[0]!, ids[1]!]);
		} finally {
			for (const id of ids) service.registry.setNeedsYou(id, null);
		}

		expect(
			(
				await post("/send", {
					to: "select:project=p01",
					body: "hi",
					dryRun: true,
				})
			).body.breakdown,
		).toEqual([
			{ machineId: service.machineId, machine: "studio", count: PER_PROJECT },
		]);
	});

	test("stop, modes & slash commands: auth, execution, deadline, unsupported & validation", async () => {
		expect((await json(`/agents/${enc(extAgent.id)}`)).body.canStop).toBe(true);
		for (const answer of ["interrupted", "not-running"] as const) {
			const pending = postAs(`/agents/${enc(extAgent.id)}/stop`, {});
			await until(() => interrupts.length > 0);
			const { requestId } = interrupts.shift()!;
			expect(
				service.interrupts.answer("alpha:s0", {
					requestId,
					result: "interrupted",
				}),
			).toEqual({ ok: false });
			await service.handle(extCaller, "interrupt_result", {
				requestId,
				result: answer,
			});
			expect((await pending).body).toEqual({
				agentId: extAgent.id,
				result: answer,
				via: "extension",
			});
		}
		expect(store.auditLog(1)[0]).toMatchObject({
			principal: `human:${OWNER}@phone`,
			op: "stop",
			target: extAgent.id,
			detail: "not-running · extension",
			ok: true,
		});

		const timed = postAs(`/agents/${enc(extAgent.id)}/stop`, {});
		await until(() => interrupts.length > 0);
		const missedId = interrupts.shift()!.requestId;
		expect((await timed).body).toMatchObject({
			result: "pending",
			via: "extension",
		});
		expect(
			service.interrupts.answer(extAgent.id, {
				requestId: missedId,
				result: "interrupted",
			}),
		).toEqual({ ok: false });

		expect((await json("/agents/alpha%3As0")).body.canStop).toBe(false);
		expect((await post("/agents/alpha%3As0/stop", {})).status).toBe(401);
		expect((await postAs("/agents/alpha%3As0/stop", {})).body).toMatchObject({
			agentId: "alpha:s0",
			result: "unsupported",
		});
		expect(store.auditLog(1)[0]).toMatchObject({
			target: "alpha:s0",
			ok: false,
		});
		expect((await postAs("/agents/pi%3Anobody/stop", {})).status).toBe(404);
		expect(
			await statusOf("/agents/alpha%3As0/stop", {
				method: "POST",
				body: "{not json",
				headers: { Authorization: `Bearer ${sessionToken}` },
			}),
		).toBe(400);
		expect(
			(await postAs("/agents/alpha%3As0/stop", { assertion: {}, junk: 1 }))
				.status,
		).toBe(400);

		const id = enc(extAgent.id);
		expect((await json(`/agents/${id}/modes`)).body).toMatchObject({
			modes: [],
			canSwitch: false,
		});
		const cat = await json(`/agents/${id}/commands`);
		expect(cat.body.runnable).toBe(true);
		expect(cat.body.commands).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "compact", source: "builtin" }),
				expect.objectContaining({ name: "deploy", source: "user" }),
			]),
		);
		controls.length = 0;
		expect(
			(await post(`/agents/${id}/command`, { line: "/deploy now" })).status,
		).toBe(401);
		expect(controls.filter((c) => c.kind === "command")).toEqual([]);
		expect(
			(await postAs(`/agents/${id}/command`, { line: "/deploy now" })).body,
		).toMatchObject({ result: "ok", via: "extension" });
		for (const line of ["/deploy\nrm -rf ~", "deploy", 42])
			expect((await postAs(`/agents/${id}/command`, { line })).status).toBe(
				400,
			);
		expect(
			(await postAs(`/agents/${id}/mode`, { mode: "plan" })).body,
		).toMatchObject({ result: "unsupported" });
	});

	test("send framing: unverified app vs verified user, held preservation & replies", async () => {
		expect(
			(await post("/send", { ids: [extAgent.id], body: "unverified hello" }))
				.status,
		).toBe(200);
		expect(pushes.at(-1)!.text).toStartWith(
			"[pulsar] Pulsar app on phone (not verified as your operator):",
		);

		service.registry.setIdentity(extAgent, { inbound: "hold" });
		const before = pushes.length;
		try {
			await post("/send", { ids: [extAgent.id], body: "HELD unverified" });
			await postAs("/send", { ids: [extAgent.id], body: "HELD verified" });
		} finally {
			service.registry.setIdentity(extAgent, { inbound: "accept" });
		}
		await until(() => pushes.length >= before + 2);
		const textOf = (s: string) =>
			pushes.slice(before).find((p) => p.text.includes(s))!.text;
		expect(textOf("HELD unverified")).toStartWith(
			"[pulsar] Pulsar app on phone (not verified as your operator):",
		);
		expect(textOf("HELD verified")).toStartWith(
			`[human operator - ${OWNER}] HELD verified\n— via Pulsar from phone · reply: respond `,
		);

		const r = await postAs("/send", {
			ids: [extAgent.id],
			body: "rebase on main",
			expectReply: true,
		});
		const msg = r.body.message as {
			id: string;
			fromId: string;
			fromName: string;
		};
		expect(pushes.at(-1)!.text).toBe(
			`[human operator - ${OWNER}] rebase on main\n— via Pulsar from phone · waiting for your reply: respond ${msg.id}`,
		);
		expect([msg.fromId, msg.fromName]).toEqual([`user:${OWNER}`, "user"]);
		const ext = [...service.sessions.forAgent(extAgent.id)][0]!;
		await service.handle(ext, "reply", { messageId: msg.id, body: "done" });
		expect((await json(`/messages/${msg.id}/receipts`)).body).toMatchObject({
			items: [{ agentId: extAgent.id, machine: "studio", reply: "done" }],
			replies: [{ body: "done" }],
		});
	});

	test("send tokens, drift, unprefixed selector, 400/404s & non-user receipt isolation", async () => {
		service.registry.get("alpha:s400")!.inbound = "hold";
		try {
			const dry = await post("/send", {
				to: "select:project=p04",
				body: "hi",
				dryRun: true,
			});
			expect(dry.body).toMatchObject({
				dryRun: true,
				count: PER_PROJECT,
				totals: { "inbox-only": PER_PROJECT - 1, held: 1 },
			});
			expect(dry.body.preview).toHaveLength(20);
			expect(
				(await post("/send", { to: "select:project=p04", dryRun: true })).body
					.count,
			).toBe(PER_PROJECT);

			const unconfirmed = await post("/send", {
				to: "select:project=p04",
				body: "hi",
			});
			expect([unconfirmed.status, errCodeOf(unconfirmed.body)]).toEqual([
				409,
				"confirm",
			]);

			const sent = await post("/send", {
				to: "select:project=p04",
				body: "hi",
				resolveToken: dry.body.resolveToken,
			});
			expect(sent.body).toMatchObject({
				count: PER_PROJECT,
				totals: { queued: 99, held: 1 },
			});
			expect(sent.body.receipts).toHaveLength(50);

			const stale = await post("/send", {
				to: "select:project=p04",
				body: "hi",
				resolveToken: dry.body.resolveToken,
			});
			expect([stale.status, errCodeOf(stale.body)]).toEqual([
				409,
				"stale_token",
			]);

			const msgId = sent.body.message.id as string;
			expect(
				(await json(`/messages/${msgId}/receipts?limit=30`)).body,
			).toMatchObject({
				total: PER_PROJECT,
			});
			expect(
				(await json(`/messages/${msgId}/receipts?state=held`)).body.items.map(
					(r: { agentId: string }) => r.agentId,
				),
			).toEqual(["alpha:s400"]);
		} finally {
			service.registry.get("alpha:s400")!.inbound = "accept";
		}

		const dryDrift = await post("/send", {
			to: "select:project=p05",
			body: "x",
			dryRun: true,
		});
		const added = Array.from({ length: 10 }, () => addAgent("p05"));
		try {
			const drifted = await post("/send", {
				to: "select:project=p05",
				body: "x",
				resolveToken: dryDrift.body.resolveToken,
			});
			expect([
				drifted.status,
				errCodeOf(drifted.body),
				drifted.body.count,
			]).toEqual([409, "drift", PER_PROJECT + 10]);
			added.push(addAgent("p05"));
			expect(
				(
					await post("/send", {
						to: "select:project=p05",
						body: "x",
						resolveToken: drifted.body.resolveToken,
					})
				).body.count,
			).toBe(PER_PROJECT + 11);
		} finally {
			for (const a of added) service.registry.markGone(a);
		}

		const p06 = await post("/send", {
			to: "project=p06",
			body: "ping",
			dryRun: true,
		});
		expect(
			errCodeOf(
				(
					await post("/send", {
						to: "select:project=p07",
						body: "x",
						resolveToken: p06.body.resolveToken,
					})
				).body,
			),
		).toBe("stale_token");
		expect(
			(
				await post("/send", {
					to: "project=p06",
					body: "ping",
					resolveToken: p06.body.resolveToken,
				})
			).body.count,
		).toBe(PER_PROJECT);

		for (const [body, status] of [
			[{ body: "x" }, 400],
			[{ to: "agent:a", ids: ["b"], body: "x" }, 400],
			[{ to: "agent:nobody-here", body: "x" }, 404],
			[{ ids: [extAgent.id], body: "  " }, 400],
			[{ to: "select:*", body: "x", extra: 1 }, 400],
		] as const)
			expect((await post("/send", body)).status).toBe(status);
		expect(await statusOf("/send", { method: "POST", body: "{" })).toBe(400);

		const op = (await service.mailbox.send(service.registry.operator(), {
			to: `agent:${extAgent.id}`,
			body: "terminal",
			priority: "fyi",
			replyTo: null,
			expectReply: false,
		})) as { message: { id: string } };
		expect(await statusOf(`/messages/${op.message.id}/receipts`)).toBe(404);
	}, 15_000);
});

describe("live updates, event hub, passkeys & queue", () => {
	test("watched receipts, rollups, resume with Last-Event-ID, bad ids & EventSource auth", async () => {
		const sent = await post("/send", {
			ids: [extAgent.id],
			body: "status?",
			expectReply: true,
		});
		const messageId = sent.body.message.id as string;
		const streams = http.hub.streamCount;
		const s = await openEvents();
		const ready = await s.wait((e) => e.event === "ready");
		expect([
			ready.data.resumed,
			s.res.headers.get("content-type"),
			s.res.headers.get("cache-control"),
		]).toEqual([
			false,
			expect.stringContaining("text/event-stream"),
			"no-store",
		]);
		const streamId = ready.data.streamId as string;
		const machine = (await json("/tree")).body.items[0] as TreeNode;
		expect(
			await statusOf(`/subscriptions/${streamId}`, {
				method: "PUT",
				body: JSON.stringify({
					window: { group: "machines" },
					expanded: [machine.id],
					query: "status=busy",
					receipts: [messageId, "not-a-message"],
				}),
			}),
		).toBe(200);
		expect(
			(
				await s.wait(
					(e) => e.event === "receipts" && e.data.messageId === messageId,
				)
			).data,
		).toMatchObject({ full: true, total: 1 });
		expect(
			(
				await s.wait(
					(e) => e.event === "receipts" && e.data.messageId === "not-a-message",
				)
			).data.missing,
		).toBe(true);
		const snap = await s.wait(
			(e) => e.event === "tree" && e.data.full === true,
		);
		expect((snap.data.items as TreeNode[])[0]!.rollup!.busy).toBe(0);
		await s.wait((e) => e.event === "children" && e.data.full === true);
		await s.wait((e) => e.event === "query" && e.data.full === true);

		const ext = [...service.sessions.forAgent(extAgent.id)][0]!;
		await service.handle(ext, "reply", { messageId, body: "green" });
		expect(
			(
				await s.wait(
					(e) =>
						e.event === "receipts" &&
						e.data.messageId === messageId &&
						e.data.full === false,
					5000,
				)
			).data.items,
		).toEqual([expect.objectContaining({ reply: "green" })]);

		const before = s.events.length;
		for (const id of ["alpha:s800", "beta:s801", "gamma:s802"])
			service.registry.setStatus(service.registry.get(id)!, "busy");
		const update = await s.wait(
			(e) =>
				e.event === "tree" &&
				e.data.full === false &&
				s.events.indexOf(e) >= before,
		);
		expect((update.data.items as TreeNode[])[0]!.rollup!.busy).toBe(3);
		await Bun.sleep(150);
		expect(
			s.events.filter((e, i) => i >= before && e.event === "tree"),
		).toHaveLength(1);
		expect(
			(await s.wait((e) => e.event === "query" && e.data.full === false)).data
				.total,
		).toBe(3);

		const lastId = s.events.at(-1)!.id;
		s.close();
		await until(() => http.hub.streamCount === streams + 1);
		await Bun.sleep(50);
		service.registry.setStatus(service.registry.get("delta:s803")!, "busy");
		await Bun.sleep(150);
		const back = await openEvents(lastId);
		const resumed = await back.wait((e) => e.event === "ready");
		expect([resumed.data, resumed.id]).toEqual([
			expect.objectContaining({ resumed: true, streamId }),
			lastId,
		]);
		const missed = await back.wait((e) => e.event === "tree");
		expect([
			(missed.data.items as TreeNode[])[0]!.rollup!.busy,
			missed.data.full,
		]).toEqual([4, false]);
		back.close();
		for (const id of ["alpha:s800", "beta:s801", "gamma:s802", "delta:s803"])
			service.registry.setStatus(service.registry.get(id)!, "idle");

		for (const badId of [`${http.hub.bootId}.nosuchstream.5`, "oldboot.x.1"]) {
			const se = await openEvents(badId);
			await se.wait((e) => e.event === "gap");
			se.close();
		}
		expect(
			await statusOf("/subscriptions/nope", { method: "PUT", body: "{}" }),
		).toBe(404);
		expect(
			(
				await json("/subscriptions/nope?ifOpen=1", {
					method: "PUT",
					body: "{}",
				})
			).body,
		).toEqual({ ok: false });
		expect(
			await statusOf("/subscriptions/nope", {
				method: "PUT",
				body: JSON.stringify({ window: { group: "planets" } }),
			}),
		).toBe(400);

		const ac = new AbortController();
		expect(
			(
				await fetch(`${base}/api/v1/events`, {
					headers: { "Sec-Fetch-Site": "same-origin" },
					signal: ac.signal,
				})
			).status,
		).toBe(200);
		ac.abort();
		expect((await fetch(`${base}/api/v1/events`)).status).toBe(403);
	});

	test("event hub: immediate needs-you, overflow gap, receipt memo, stream cap & takeover", async () => {
		const EMPTY_SUB = {
			expanded: [],
			window: null,
			session: null,
			query: null,
			results: null,
			receipts: [],
		};

		await withHub({ coalesceMs: 600_000 }, async (_hub, readChunk, first) => {
			expect(first).toContain("event: ready");
			expect(await readChunk()).toContain("event: attention");
			service.registry.setNeedsYou("alpha:s4", {
				reason: "asked",
				detail: null,
			});
			try {
				const update = (await readChunk()) ?? "";
				expect(update).toContain("event: attention");
				expect(update).toContain('"id":"alpha:s4"');
				expect(update).toContain('"full":false');
			} finally {
				service.registry.setNeedsYou("alpha:s4", null);
			}
		});

		try {
			await withHub(
				{ coalesceMs: 5, queueMax: 4 },
				async (hub, readChunk, first) => {
					const streamId = /"streamId":"([^"]+)"/.exec(first)![1]!;
					hub.setSubscription(streamId, OWNER, {
						...EMPTY_SUB,
						window: { group: "projects" },
					});
					for (let i = 0; i < 8; i++) {
						service.registry.setStatus(
							service.registry.get(`alpha:s${i * 4}`)!,
							"busy",
						);
						await Bun.sleep(15);
					}
					let text = "";
					for (
						let c = await readChunk(200);
						c !== null;
						c = await readChunk(200)
					)
						text += c;
					expect(text).toContain("event: gap");
					expect(text).toContain('"reason":"overflow"');
				},
			);
		} finally {
			for (let i = 0; i < 8; i++)
				service.registry.setStatus(
					service.registry.get(`alpha:s${i * 4}`)!,
					"idle",
				);
		}

		const sent = await post("/send", { ids: ["alpha:s0"], body: "hi" });
		const messageId = sent.body.message.id as string;
		const orig = service.app.receipts.bind(service.app);
		let computed = 0;
		service.app.receipts = (...args: Parameters<typeof orig>) => {
			computed++;
			return orig(...args);
		};
		try {
			await withHub({ coalesceMs: 5 }, async (hub, _r, first) => {
				const streamId = /"streamId":"([^"]+)"/.exec(first)![1]!;
				hub.setSubscription(streamId, OWNER, {
					...EMPTY_SUB,
					receipts: [messageId],
				});
				await Bun.sleep(50);
				const settled = computed;
				await Bun.sleep(150);
				expect(computed).toBe(settled);
				service.store.markRead("alpha:s0", [messageId], Date.now());
				await Bun.sleep(50);
				expect(computed).toBeGreaterThan(settled);
			});
		} finally {
			service.app.receipts = orig;
		}

		const hub = new EventHub(service, { maxStreamsPerLogin: 3 });
		const bodies = Array.from({ length: 6 }, () => hub.open(OWNER, null));
		expect(hub.streamCount).toBe(3);
		hub.open("other@example.com", null);
		expect(hub.streamCount).toBe(4);
		expect(
			hub.setSubscription("whatever", "other@example.com", EMPTY_SUB),
		).toBe(false);
		for (const b of bodies) void b.cancel().catch(() => {});
		hub.stop();
	});

	test("passkey sessions & queue strip: list, stream, revoke & cross-sender ACL", async () => {
		const token = (await httpStartSession(base)).token;
		const auth = { Authorization: `Bearer ${token}` };
		const s = (await json("/hello", { headers: auth })).body.session;
		expect([s.device, s.expiresAt - s.createdAt]).toEqual([
			"MacBook",
			12 * 3600_000,
		]);
		expect((await json("/hello")).body.session).toBeNull();
		expect(
			(await json("/hello", { headers: { Authorization: "Bearer bad" } })).body
				.session,
		).toBeNull();
		expect(
			(await json("/sessions")).body.sessions.map((x: { id: string }) => x.id),
		).toContain(s.id);
		expect((await post(`/sessions/${s.id}/revoke`, {})).status).toBe(401);
		expect(
			await statusOf(`/sessions/${s.id}/revoke`, {
				method: "POST",
				body: "{}",
				headers: auth,
			}),
		).toBe(200);
		expect((await json("/hello", { headers: auth })).body.session).toBeNull();
		expect(
			store
				.auditLog(5)
				.some((a) => a.op === "session.revoke" && a.target === s.id),
		).toBe(true);
		expect(
			(
				await post("/session/verify", {
					requestId: "session:nope",
					assertion: {},
				})
			).status,
		).toBe(403);

		const agent = addAgent("zz-queue");
		const sent = await post("/send", {
			ids: [agent.id],
			body: "when you get a moment",
		});
		const mid = sent.body.message.id as string;
		expect((await json(`/agents/${enc(agent.id)}/queue`)).body.items).toEqual([
			expect.objectContaining({
				messageId: mid,
				mine: true,
				state: "next-turn",
			}),
		]);
		const ev = await openEvents();
		const ready = await ev.wait((e) => e.event === "ready");
		await api(`/subscriptions/${ready.data.streamId as string}`, {
			method: "PUT",
			body: JSON.stringify({ queue: [agent.id] }),
		});
		await ev.wait(
			(e) =>
				e.event === "queue" &&
				e.data.agentId === agent.id &&
				(e.data.items as unknown[]).length === 1,
		);
		const q = `/agents/${enc(agent.id)}/queue/${mid}`;
		expect((await post(`${q}/edit`, {})).status).toBe(400);
		expect((await post(`${q}/withdraw`, {})).body.receipt).toMatchObject({
			state: "withdrawn",
		});
		await ev.wait(
			(e) =>
				e.event === "queue" &&
				e.data.agentId === agent.id &&
				(e.data.items as unknown[]).length === 0,
			5000,
		);
		ev.close();

		const other = await service.mailbox.send(extAgent, {
			to: `agent:${agent.id}`,
			body: "from pi",
			priority: "normal",
			replyTo: null,
			expectReply: false,
		});
		const q2 = `/agents/${enc(agent.id)}/queue/${other.message.id}`;
		const refused = await post(`${q2}/withdraw`, {});
		expect([refused.status, errCodeOf(refused.body)]).toEqual([
			401,
			"session_required",
		]);
		expect((await postAs(`${q2}/edit`, { body: "x" })).status).toBe(403);
		expect((await postAs(`${q2}/withdraw`, {})).body.receipt).toMatchObject({
			state: "withdrawn",
		});
	});
});
