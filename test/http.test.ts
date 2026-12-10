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
import type {
	AgentsPage,
	AttentionList,
	Hello,
	Page,
	TreePage,
} from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { AgentRow, TreeNode } from "../src/service/views.ts";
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

/** A synthetic agent with no push path (its harness has no driver). */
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
const json = <T = Record<string, unknown>>(path: string, init?: RequestInit) =>
	rig.json<T>(path, init);
const post = (path: string, body: unknown) => rig.post(path, body);
const postAs = (path: string, body: unknown) => rig.postAs(path, body);
const startSession = async (origin = base) =>
	(await httpStartSession(origin)).token;
const errCode = async (res: Response) =>
	((await res.json()) as { error: { code: string } }).error.code;
const errCodeOf = (body: Record<string, unknown>) =>
	(body.error as { code: string }).code;

/** Raw node:http GET allowing custom Host headers, keep-alive agents, and raw bytes. */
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
		const port = opts.port ?? http.port;
		const req = httpRequest(
			{ host: "127.0.0.1", port, path, headers, agent: opts.agent },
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

const rawGet = async (path: string, headers: Record<string, string>) => {
	const r = await rawReq(path, headers);
	return { status: r.status, body: r.body.toString("utf8") };
};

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
			// A hashed build asset with its precompressed sidecars (finish-dist.ts).
			writeFileSync(join(web, "_app", "main.abc123.js"), BUNDLE);
			writeFileSync(
				join(web, "_app", "main.abc123.js.br"),
				brotliCompressSync(BUNDLE),
			);
			writeFileSync(join(web, "_app", "main.abc123.js.gz"), gzipSync(BUNDLE));
			return {
				// Never the machine's own: the real ports run the installed `pi --version` and read ~/.pi.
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
	// Seed the pool as one durable write before the HTTP server starts.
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
	test("hello needs only identity", async () => {
		const res = await fetch(`${base}/api/v1/hello`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			machineId: service.machineId,
			machine: "studio",
			fedProtocol: [1, 1],
			you: { login: OWNER, node: "phone" },
		});
		expect(typeof body.version).toBe("string");
	});

	test("hello carries the served app's build id once the app has one", async () => {
		const index = join(dir, "web", "index.html");
		const original = "<!doctype html><title>pulsar</title>";
		const helloBuild = async () =>
			(
				(await (await fetch(`${base}/api/v1/hello`)).json()) as {
					webBuild?: string;
				}
			).webBuild;
		expect(await helloBuild()).toBeUndefined();
		try {
			writeFileSync(
				index,
				'<!doctype html><head><meta name="pulsar-build" content="0123456789ab"><title>pulsar</title>',
			);
			utimesSync(index, new Date(), new Date(Date.now() + 5_000));
			expect(await helloBuild()).toBe("0123456789ab");
		} finally {
			writeFileSync(index, original);
			utimesSync(index, new Date(), new Date(Date.now() + 10_000));
		}
		expect(await helloBuild()).toBeUndefined();
	});

	test("an API call without X-Pulsar is refused", async () => {
		const res = await fetch(`${base}/api/v1/agents`);
		expect(res.status).toBe(403);
		expect(await errCode(res)).toBe("missing_header");
		expect(
			(await fetch(`${base}/api/v1/agents`, { headers: { "X-Pulsar": "yes" } }))
				.status,
		).toBe(403);
	});

	test.each([
		[
			"a POST without the header is refused before it runs",
			"/api/v1/send",
			{
				method: "POST",
				headers: { "Content-Type": "text/plain" },
				body: JSON.stringify({ to: "select:*", body: "hi" }),
			},
		],
		[
			"a cross-site fetch is refused",
			"/api/v1/agents",
			{ headers: { "X-Pulsar": "1", "Sec-Fetch-Site": "cross-site" } },
		],
	] as const)("%s", async (_label, path, init) => {
		expect((await fetch(`${base}${path}`, init)).status).toBe(403);
	});

	test("a foreign Origin is refused; an allowed one gets CORS", async () => {
		const bad = await api("/agents", {
			headers: { Origin: "https://evil.example" },
		});
		expect(bad.status).toBe(403);
		expect(bad.headers.get("access-control-allow-origin")).toBeNull();
		const good = await api("/agents?limit=1", { headers: { Origin: base } });
		expect(good.status).toBe(200);
		expect(good.headers.get("access-control-allow-origin")).toBe(base);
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
		const evilPre = await fetch(`${base}/api/v1/send`, {
			method: "OPTIONS",
			headers: { Origin: "https://evil.example" },
		});
		expect(evilPre.status).toBe(403);
	});

	test("an unknown Host is refused (DNS rebinding)", async () => {
		expect(
			(await rawGet("/api/v1/hello", { Host: "evil.example:80" })).status,
		).toBe(421);
		expect(
			(await rawGet("/api/v1/hello", { Host: `localhost:${http.port}` }))
				.status,
		).toBe(200);
	});

	test("security headers on the API, static files and refusals", async () => {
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
	});

	test("the static app: files, SPA routes, no traversal", async () => {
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
			(
				await rawGet("/..%2F..%2Fetc%2Fpasswd", {
					Host: `127.0.0.1:${http.port}`,
				})
			).body,
		).not.toContain("root:");
	});

	test("static files: precompressed by Accept-Encoding, ETags, cache policy", async () => {
		const path = "/_app/main.abc123.js";
		const br = await rawFetch(path, { "Accept-Encoding": "gzip, deflate, br" });
		expect(br.status).toBe(200);
		expect(br.headers["content-encoding"]).toBe("br");
		expect(br.headers.vary).toBe("Accept-Encoding");
		expect(Number(br.headers["content-length"])).toBe(br.body.length);
		expect(brotliDecompressSync(br.body).toString()).toBe(BUNDLE);
		expect(br.headers["cache-control"]).toBe(
			"public, max-age=31536000, immutable",
		);
		expect(br.headers["content-security-policy"]).toContain(
			"script-src 'self'",
		);
		expect(br.headers["x-content-type-options"]).toBe("nosniff");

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
		expect(again.status).toBe(304);
		expect(again.body.length).toBe(0);
		expect(again.headers["cache-control"]).toBe(
			"public, max-age=31536000, immutable",
		);

		for (const p of ["/", "/agents/x", "/app.js"])
			expect((await rawFetch(p, {})).headers["cache-control"]).toBe("no-cache");
		const missing = await rawFetch("/_app/gone.js", {});
		expect(missing.status).toBe(404);
		expect(missing.headers["cache-control"]).toBe("no-cache");
		expect((await api("/agents?limit=1")).headers.get("cache-control")).toBe(
			"no-store",
		);
	});

	test("the QR endpoint returns the app URL as SVG", async () => {
		const res = await api("/qr");
		expect(res.headers.get("content-type")).toContain("image/svg+xml");
		expect(await res.text()).toContain("<svg");
		expect(
			(
				await fetch(`${base}/api/v1/qr`, {
					headers: { "Sec-Fetch-Site": "same-origin" },
				})
			).status,
		).toBe(200);
	});

	test("unknown endpoints are JSON 404s", async () => {
		const r = await json<{ error: { code: string } }>("/nope");
		expect(r.status).toBe(404);
		expect(r.body.error.code).toBe("not_found");
	});
});

describe("identity from the connection only", () => {
	test("a login other than the owner is refused, whatever the headers claim", async () => {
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
	});

	test("an identity lookup that cannot finish is a 503 to retry, never a 403", async () => {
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
				expect(first.status).toBe(503);
				expect(first.headers.get("retry-after")).toBe("2");
				expect(await errCode(first)).toBe("identity_unavailable");
				expect(
					(await fetch(`${url}/api/v1/hello`, { headers: { "X-Pulsar": "1" } }))
						.status,
				).toBe(200);
			},
		);
	});

	test("identity headers on the owner's connection are ignored", async () => {
		const r = await json<{
			you: { login: string; node: string; name?: string };
		}>("/hello", {
			headers: {
				"Tailscale-User-Login": "intruder@evil.example",
				"Tailscale-User-Name": "x",
			},
		});
		expect(r.body.you).toEqual({ login: OWNER, node: "phone", name: OWNER });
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
				const sharingPath = `/agents/${extAgent.id}/sharing`;
				const set = (shared: boolean, revision: number) =>
					json(sharingPath, {
						method: "PUT",
						headers: { Authorization: `Bearer ${sessionToken}` },
						body: JSON.stringify({ shared, revision }),
					});
				const headers = { "X-Pulsar": "1", "Content-Type": "application/json" };
				const peerGet = (path: string, hdrs = headers) =>
					fetch(`${origin}${path}`, { headers: hdrs });
				try {
					expect((await set(true, 0)).body).toEqual({
						shared: true,
						revision: 1,
					});
					const dir = (await (await peerGet("/api/v1/shared")).json()) as {
						sessions: { id: string }[];
					};
					expect(dir.sessions.map((s) => s.id)).toEqual([extAgent.id]);
					const listed = (await (await peerGet("/api/v1/agents")).json()) as {
						items: { id: string; name: string }[];
					};
					expect(listed.items.map((r) => r.name)).toEqual([extAgent.name]);
					const nativeId = enc(listed.items[0]!.id);
					expect((await peerGet(`/api/v1/agents/${nativeId}`)).ok).toBe(true);
					expect((await peerGet("/api/v1/sessions/saved")).status).toBe(403);
					const token = await startSession(origin);
					const authHeaders = { ...headers, Authorization: `Bearer ${token}` };
					const snapshot = (await (await peerGet("/api/v1/hello")).json()) as {
						agents: number;
						sharedAccess: boolean;
						features: string[];
					};
					expect(snapshot).toMatchObject({ agents: 1, sharedAccess: true });
					expect(snapshot.features).not.toContain("events");
					expect((await peerGet("/api/v1/events")).status).toBe(403);
					expect(
						(await peerGet("/api/v1/agents/private/transcript", authHeaders))
							.status,
					).toBe(404);
					const nativeSend = () =>
						fetch(`${origin}/api/v1/send`, {
							method: "POST",
							headers: authHeaders,
							body: JSON.stringify({
								ids: [listed.items[0]!.id],
								body: "native app",
							}),
						});
					expect((await nativeSend()).ok).toBe(true);
					const send = (revision: number) =>
						fetch(`${origin}/api/v1/shared/${extAgent.id}/send`, {
							method: "POST",
							headers: authHeaders,
							body: JSON.stringify({ body: "team test", revision }),
						});
					expect((await send(1)).status).toBe(200);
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
					const decision = {
						decision: "allow-once",
						inputHash: prompt.inputHash,
						revision: 1,
					};
					const att = (await (
						await peerGet("/api/v1/attention", authHeaders)
					).json()) as AttentionList;
					const scopedPrompt = att.items[0]!.approval!.requestId;
					const decisions = await Promise.all([
						fetch(`${origin}/api/v1/approvals/${enc(scopedPrompt)}/decide`, {
							method: "POST",
							headers: authHeaders,
							body: JSON.stringify({
								decision: "allow-once",
								inputHash: prompt.inputHash,
							}),
						}),
						fetch(
							`${base}/api/v1/shared/${extAgent.id}/approvals/${prompt.requestId}`,
							{
								method: "POST",
								headers: {
									...headers,
									Authorization: `Bearer ${sessionToken}`,
								},
								body: JSON.stringify(decision),
							},
						),
					]);
					expect(decisions.every((r) => r.ok)).toBe(true);
					const outcomes = await Promise.all(
						decisions.map(async (r) => (await r.json()) as { won: boolean }),
					);
					expect(outcomes.map((r) => r.won).sort()).toEqual([false, true]);
					expect(await pending).toBeTruthy();
					const presence = service.approvals.presenceCard(extCaller, extAgent, {
						title: "Machine setting",
						message: "Change mesh membership?",
						input: {},
						timeoutMs: 5000,
					});
					try {
						const list = await peerGet(
							`/api/v1/shared/${extAgent.id}/approvals?revision=1`,
							authHeaders,
						);
						expect(await list.text()).not.toContain(presence.id);
						const forged = await fetch(
							`${origin}/api/v1/shared/${extAgent.id}/approvals/${presence.id}`,
							{
								method: "POST",
								headers: authHeaders,
								body: JSON.stringify(decision),
							},
						);
						expect(forged.status).toBe(404);
					} finally {
						service.approvals.endPresence(presence.id, false, "test");
						await presence.result;
					}
					expect(
						(
							await fetch(`${origin}/api/v1/shared/${extAgent.id}/act`, {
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
					expect((await send(1)).status).toBe(403);
					expect((await set(true, 2)).status).toBe(200);
					expect((await nativeSend()).status).toBe(404);
					expect((await send(1)).status).toBe(404);
				} finally {
					await set(false, 3);
				}
			},
		);
	});

	test("an unidentified connection is refused", async () => {
		await withTransport({ identify: async () => null }, async (url) => {
			expect((await fetch(`${url}/api/v1/hello`)).status).toBe(403);
		});
	});

	test("a failed whois isn't kept for the connection: the next request on it looks again", async () => {
		let calls = 0;
		await withTransport(
			{
				identify: async () =>
					++calls === 1 ? null : { login: OWNER, node: "phone", nodeId: "n" },
			},
			async (_url, port) => {
				const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
				const localPorts: number[] = [];
				try {
					const hit = () =>
						rawReq(
							"/api/v1/hello",
							{ "X-Pulsar": "1" },
							{ port, agent, localPorts },
						);
					expect((await hit()).status).toBe(403);
					expect((await hit()).status).toBe(200);
					expect(localPorts[0]).toBe(localPorts[1]!);
					expect(calls).toBe(2);
				} finally {
					agent.destroy();
				}
			},
		);
	});

	test("a stale identity isn't kept for the connection: it is asked again until a fresh whois confirms it", async () => {
		let calls = 0;
		await withTransport(
			{
				identify: async () => {
					calls++;
					return { login: OWNER, node: "phone", nodeId: "n" };
				},
				confirmed: () => calls >= 2,
			},
			async (_url, port) => {
				const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
				const localPorts: number[] = [];
				try {
					const hit = () =>
						rawReq(
							"/api/v1/hello",
							{ "X-Pulsar": "1" },
							{ port, agent, localPorts },
						);
					expect((await hit()).status).toBe(200);
					expect((await hit()).status).toBe(200);
					expect((await hit()).status).toBe(200);
					expect(new Set(localPorts).size).toBe(1);
					expect(calls).toBe(2);
				} finally {
					agent.destroy();
				}
			},
		);
	});

	test("binding every interface is refused", () => {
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
});

describe("pool views on 2,000 agents", () => {
	test("tree by machine: one local machine with rollups", async () => {
		const t0 = performance.now();
		const r = await json<Page<TreeNode>>("/tree");
		const ms = performance.now() - t0;
		expect(r.body.total).toBe(1);
		const m = r.body.items[0]!;
		expect(m).toMatchObject({
			kind: "machine",
			label: "studio",
			machineId: service.machineId,
			link: "local",
			childCount: PROJECTS + 1,
		});
		expect(m.rollup).toMatchObject({
			agents: TOTAL,
			needsYou: 0,
			busy: 0,
			idle: TOTAL - 1,
			unknown: 1,
			offline: 0,
		});
		expect(ms).toBeLessThan(2500);
	});

	test("children page through projects, then agents", async () => {
		const m = (await json<Page<TreeNode>>("/tree")).body.items[0]!;
		const first = await json<Page<TreeNode>>(
			`/tree/${enc(m.id)}/children?limit=5`,
		);
		expect(first.body.total).toBe(PROJECTS + 1);
		expect(first.body.items.map((i) => i.label)).toEqual([
			"p00",
			"p01",
			"p02",
			"p03",
			"p04",
		]);
		expect(first.body.items[0]!.rollup!.agents).toBe(PER_PROJECT);
		const second = await json<Page<TreeNode>>(
			`/tree/${enc(m.id)}/children?limit=5&cursor=${first.body.nextCursor}`,
		);
		expect(second.body.items[0]!.label).toBe("p05");
		const agents = await json<Page<TreeNode>>(
			`/tree/${enc(first.body.items[0]!.id)}/children?limit=60`,
		);
		expect(agents.body.total).toBe(PER_PROJECT);
		expect(agents.body.items.length).toBe(60);
		expect(agents.body.items[0]!.kind).toBe("agent");
		expect(agents.body.items[0]!.agent!.project).toBe("p00");
		expect(agents.body.nextCursor).not.toBeNull();
	});

	test("tree with expand: the named branches' first pages ride along", async () => {
		const plain = await json<TreePage>("/tree");
		expect(plain.body.expanded).toBeUndefined();
		const m = plain.body.items[0]!;
		const p00 = `${m.id}/p:p00`;
		const r = await json<TreePage>("/tree?expand=default");
		expect(r.body.items).toEqual(plain.body.items);
		expect(Object.keys(r.body.expanded!)).toEqual([m.id]);
		const kids = r.body.expanded![m.id]!;
		expect(kids.total).toBe(PROJECTS + 1);
		expect(kids.items.length).toBe(PROJECTS + 1);
		expect(kids.items[0]!.label).toBe("p00");
		const named = await json<TreePage>(`/tree?expand=${enc(`${p00},zz`)}`);
		const direct = await json<Page<TreeNode>>(`/tree/${enc(p00)}/children`);
		expect(named.body.expanded).toEqual({ [p00]: direct.body });
	});

	test("JSON responses are compressed for clients that accept it", async () => {
		const plain = await api("/agents?limit=200", {
			headers: { "Accept-Encoding": "identity" },
		});
		const text = await plain.text();
		expect(plain.headers.get("content-encoding")).toBeNull();
		for (const encName of ["br", "gzip"]) {
			const res = await fetch(`${base}/api/v1/agents?limit=200`, {
				headers: { "X-Pulsar": "1", "Accept-Encoding": encName },
				decompress: false,
			} as RequestInit);
			expect(res.headers.get("content-encoding")).toBe(encName);
			expect(res.headers.get("vary")).toContain("Accept-Encoding");
			const raw = Buffer.from(await res.arrayBuffer());
			expect(raw.length).toBeLessThan(text.length / 3);
			const back =
				encName === "br" ? brotliDecompressSync(raw) : gunzipSync(raw);
			expect(back.toString("utf8")).toBe(text);
		}
		const small = await fetch(`${base}/api/v1/hello`, {
			headers: { "X-Pulsar": "1", "Accept-Encoding": "br" },
			decompress: false,
		} as RequestInit);
		expect(small.headers.get("content-encoding")).toBeNull();
		expect(((await small.json()) as Hello).machineId).toBeTruthy();
	});

	test("tree by project, filtered", async () => {
		const r = await json<Page<TreeNode>>(
			"/tree?group=projects&filter=harness%3Dalpha&limit=500",
		);
		expect(r.body.total).toBe(PROJECTS);
		expect(r.body.items[0]!.rollup!.agents).toBe(PER_PROJECT / 4);
		const kids = await json<Page<TreeNode>>(
			`/tree/${enc(r.body.items[0]!.id)}/children?filter=harness%3Dalpha`,
		);
		expect(kids.body.items).toHaveLength(1);
		expect(kids.body.items[0]).toMatchObject({
			kind: "machine",
			childCount: PER_PROJECT / 4,
		});
	});

	test("bad node ids and cursors are 400s", async () => {
		for (const path of [
			"/tree/zz/children",
			"/agents?cursor=bogus",
			"/agents?limit=0",
			"/tree?group=planets",
		])
			expect((await api(path)).status).toBe(400);
	});

	test("agents: selector, paging, counts and wakeability", async () => {
		const held = service.registry.get("alpha:s0")!;
		held.inbound = "hold";
		const refusing = service.registry.get("beta:s1")!;
		refusing.inbound = "refuse";
		try {
			const t0 = performance.now();
			const one = await json<AgentsPage>(
				"/agents?selector=project%3Dp00&limit=60&sort=name",
			);
			expect(performance.now() - t0).toBeLessThan(2500);
			expect(one.body.total).toBe(PER_PROJECT);
			expect(one.body.machines).toBe(1);
			expect(one.body.items).toHaveLength(60);
			const two = await json<AgentsPage>(
				`/agents?selector=project%3Dp00&limit=60&sort=name&cursor=${one.body.nextCursor}`,
			);
			expect(two.body.items).toHaveLength(40);
			expect(two.body.nextCursor).toBeNull();
			const all = [...one.body.items, ...two.body.items];
			expect(new Set(all.map((a) => a.id)).size).toBe(PER_PROJECT);
			const byId = new Map(all.map((a) => [a.id, a]));
			expect(byId.get("alpha:s0")!.wake).toBe("held");
			expect(byId.get("beta:s1")!.wake).toBe("refuses");
			expect(byId.get("gamma:s2")!.wake).toBe("inbox-only");
			expect(byId.get("gamma:s2")!.address).toBe(
				`${service.machineId}/gamma:s2`,
			);
			const ext = await json<AgentsPage>(`/agents?selector=${extAgent.id}`);
			expect(ext.body.items[0]!.wake).toBe("wakes");
			expect((await json<AgentsPage>("/agents?limit=1")).body.total).toBe(
				TOTAL,
			);
		} finally {
			held.inbound = "accept";
			refusing.inbound = "accept";
		}
	});

	test("facets count within the match, each ignoring its own filter", async () => {
		const r = await json<{
			total: number;
			facet: string;
			values: Array<{ value: string; count: number; term: string }>;
			more: number;
		}>("/facets?selector=project%3Dp03%20harness%3Dalpha&facet=project&top=5");
		expect(r.body.total).toBe(PER_PROJECT / 4);
		expect(r.body.values).toHaveLength(5);
		expect(r.body.values.every((v) => v.count === PER_PROJECT / 4)).toBe(true);
		expect(r.body.values[0]!.term).toBe("project=p00");
		expect(r.body.more).toBe(PROJECTS - 5);
		const search = await json<{
			values: Array<{ value: string }>;
			more: number;
		}>("/facets?selector=project%3Dp03&facet=project&q=p1");
		expect(search.body.values.map((v) => v.value)).toContain("p10");
		expect(search.body.values.every((v) => v.value.includes("p1"))).toBe(true);
		const t0 = performance.now();
		const every = await json<{
			total: number;
			facets: Record<
				string,
				{ values: Array<{ value: string; count: number }>; more: number }
			>;
		}>("/facets?selector=project%3Dp03");
		expect(performance.now() - t0).toBeLessThan(4000);
		expect(every.body.total).toBe(PER_PROJECT);
		expect(every.body.facets.harness!.values.map((v) => v.count)).toEqual([
			25, 25, 25, 25,
		]);
		expect(every.body.facets.machine!.values).toEqual([
			{ value: "studio", count: PER_PROJECT, term: "machine=studio" } as never,
		]);
		expect(every.body.facets.role!.values[0]).toMatchObject({
			value: "reviewer",
			count: 2,
		});
	});

	test("search groups machines, projects, agents and tags, five each", async () => {
		const r = await json<{
			machines: Array<{ name: string }>;
			projects: Array<{ name: string; agents: number }>;
			agents: AgentRow[];
			tags: Array<{ tag: string }>;
		}>("/search?q=p1");
		expect(r.body.projects.length).toBe(5);
		expect(r.body.projects[0]!.agents).toBe(PER_PROJECT);
		expect(r.body.tags.length).toBeLessThanOrEqual(5);
		const m = await json<{ machines: Array<{ name: string; agents: number }> }>(
			"/search?q=stud",
		);
		expect(m.body.machines).toEqual([
			expect.objectContaining({ name: "studio", agents: TOTAL }),
		]);
		expect(
			(await json<{ agents: unknown[] }>("/search?q=")).body.agents,
		).toEqual([]);
	});

	test("recent lists the latest agents", async () => {
		expect(
			(await json<{ items: AgentRow[] }>("/recent?limit=3")).body.items,
		).toHaveLength(3);
	});

	test("needs-you: derived status, virtual tag, attention, rollups", async () => {
		const agent = service.registry.get("delta:s3")!;
		service.registry.setNeedsYou(agent.id, {
			reason: "approval",
			detail: "Bash",
		});
		try {
			const att = await json<AttentionList>("/attention");
			expect(att.body.total).toBe(1);
			expect(att.body.items[0]).toMatchObject({
				kind: "approval",
				title: "Bash",
				agent: {
					id: agent.id,
					state: "needs-you",
					needsYou: { reason: "approval", detail: "Bash" },
				},
			});
			const tagged = await json<AgentsPage>("/agents?selector=needs%3Dyou");
			expect(tagged.body.items.map((a) => a.id)).toEqual([agent.id]);
			expect(tagged.body.items[0]!.tags).toContain("needs:you");
			expect(
				(
					await json<AgentsPage>(
						`/agents?selector=project%3D${agent.project}&limit=1`,
					)
				).body.items[0]!.id,
			).toBe(agent.id);
			expect(
				(await json<Page<TreeNode>>("/tree")).body.items[0]!.rollup,
			).toMatchObject({
				needsYou: 1,
				idle: TOTAL - 2,
				unknown: 1,
			});
			expect(agent.tags).not.toContain("needs:you");
		} finally {
			service.registry.setNeedsYou(agent.id, null);
		}
		expect((await json<{ total: number }>("/attention")).body.total).toBe(0);
	});
});

describe("hardening", () => {
	test("CSP forbids base, form and object targets; big bodies get 413", async () => {
		const csp = (await api("/hello")).headers.get("content-security-policy")!;
		for (const d of [
			"base-uri 'none'",
			"form-action 'none'",
			"object-src 'none'",
		])
			expect(csp).toContain(d);
		const big = await api("/send", {
			method: "POST",
			body: JSON.stringify({
				to: "select:*",
				body: "x".repeat(3 * 1024 * 1024),
			}),
		});
		expect(big.status).toBe(413);
		expect(await errCode(big)).toBe("too_large");
	});
});

describe("app contract", () => {
	test("hosted task summaries reach the owner and writes require a passkey", async () => {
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
		const unregister = service.acting.register(
			"hosted.write",
			({ user, params }) => writes.run(user.login, params),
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
			unregister();
		}
	});

	test("hello names the app URL, the login, totals and features", async () => {
		const r = await json<Hello>("/hello");
		expect(r.body).toMatchObject({
			machine: "studio",
			appUrl: `http://127.0.0.1:${http.port}/`,
			you: { login: OWNER },
			machines: 1,
			firstRun: false,
		});
		expect(r.body.agents).toBeGreaterThan(0);
		for (const f of ["send", "stop", "approvals"] as const)
			expect(r.body.features).toContain(f);
	});

	test("one agent by id, a 404 for an unknown one", async () => {
		const r = await json<AgentRow>(`/agents/${enc(extAgent.id)}`);
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({ id: extAgent.id, wake: "wakes" });
		expect(typeof r.body.stateSince).toBe("number");
		expect((await api("/agents/pi%3Anobody")).status).toBe(404);
	});

	test("attention: approvals first, then questions, newest first", async () => {
		const ids = ["gamma:s10", "delta:s11", "alpha:s12"];
		const at = Date.now;
		let now = at();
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
			Date.now = at;
		}
		try {
			expect(
				(await json<AttentionList>("/attention")).body.items.map(
					(i) => i.agent.id,
				),
			).toEqual([ids[2]!, ids[0]!, ids[1]!]);
		} finally {
			for (const id of ids) service.registry.setNeedsYou(id, null);
		}
	});

	test("stop asks the agent's extension and audits the result", async () => {
		expect(
			(await json<AgentRow>(`/agents/${enc(extAgent.id)}`)).body.canStop,
		).toBe(true);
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
			const r = await pending;
			expect(r.status).toBe(200);
			expect(r.body).toEqual({
				agentId: extAgent.id,
				result: answer,
				via: "extension",
			});
		}
		const audit = store.auditLog(2);
		expect(audit[0]).toMatchObject({
			principal: `human:${OWNER}@phone`,
			op: "stop",
			target: extAgent.id,
			detail: "not-running · extension",
			ok: true,
		});
		expect(audit[1]!.detail).toBe("interrupted · extension");
	});

	test("an extension that receives Stop but misses its reply deadline leaves the result pending", async () => {
		const response = postAs(`/agents/${enc(extAgent.id)}/stop`, {});
		await until(() => interrupts.length > 0);
		const { requestId } = interrupts.shift()!;
		const r = await response;
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({ result: "pending", via: "extension" });
		expect(
			service.interrupts.answer(extAgent.id, {
				requestId,
				result: "interrupted",
			}),
		).toEqual({ ok: false });
		expect(interrupts).toHaveLength(0);
	});

	test("stop on an agent no driver can reach says unsupported", async () => {
		expect((await json<AgentRow>("/agents/alpha%3As0")).body.canStop).toBe(
			false,
		);
		expect((await post("/agents/alpha%3As0/stop", {})).status).toBe(401);
		const r = await postAs("/agents/alpha%3As0/stop", {});
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({
			agentId: "alpha:s0",
			result: "unsupported",
		});
		expect(store.auditLog(1)[0]).toMatchObject({
			target: "alpha:s0",
			ok: false,
		});
		expect((await postAs("/agents/pi%3Anobody/stop", {})).status).toBe(404);
		expect(
			(
				await json("/agents/alpha%3As0/stop", {
					method: "POST",
					body: "{not json",
					headers: { Authorization: `Bearer ${sessionToken}` },
				})
			).status,
		).toBe(400);
		expect(
			(await postAs("/agents/alpha%3As0/stop", { assertion: {}, junk: 1 }))
				.status,
		).toBe(400);
	});

	test("modes and slash commands: reads, then acting ops with Prove Human", async () => {
		const id = enc(extAgent.id);
		const modes = await json<{ modes: unknown[]; canSwitch: boolean }>(
			`/agents/${id}/modes`,
		);
		expect(modes.status).toBe(200);
		expect(modes.body).toMatchObject({ modes: [], canSwitch: false });
		const cat = await json<{
			runnable: boolean;
			commands: Array<{ name: string; source: string }>;
		}>(`/agents/${id}/commands`);
		expect(cat.status).toBe(200);
		expect(cat.body.runnable).toBe(true);
		expect(cat.body.commands).toContainEqual(
			expect.objectContaining({ name: "compact", source: "builtin" }),
		);
		expect(cat.body.commands).toContainEqual(
			expect.objectContaining({ name: "deploy", source: "user" }),
		);
		controls.length = 0;
		expect(
			(await post(`/agents/${id}/command`, { line: "/deploy now" })).status,
		).toBe(401);
		expect(controls.filter((c) => c.kind === "command")).toEqual([]);
		const ran = await postAs(`/agents/${id}/command`, { line: "/deploy now" });
		expect(ran.status).toBe(200);
		expect(ran.body).toMatchObject({ result: "ok", via: "extension" });
		expect(controls.filter((c) => c.kind === "command")).toEqual([
			expect.objectContaining({ kind: "command", line: "/deploy now" }),
		]);
		expect(store.auditLog(1)[0]).toMatchObject({
			op: "agents.command",
			target: extAgent.id,
			ok: true,
		});
		for (const line of ["/deploy\nrm -rf ~", "deploy", 42])
			expect((await postAs(`/agents/${id}/command`, { line })).status).toBe(
				400,
			);
		const mode = await postAs(`/agents/${id}/mode`, { mode: "plan" });
		expect(mode.status).toBe(200);
		expect(mode.body).toMatchObject({ result: "unsupported" });
	});

	test("approvals check their body", async () => {
		expect((await post("/approvals/x/decide", {})).status).toBe(400);
	});

	test("tree nodes carry selectors that pick their agents; sort orders groups", async () => {
		const p00 = (
			await json<Page<TreeNode>>("/tree?group=projects&limit=3&sort=name")
		).body.items[0]!;
		expect(p00.selector).toBe("project=p00");
		const picked = await json<AgentsPage>(
			`/agents?selector=${enc(p00.selector)}&limit=1`,
		);
		expect(picked.body.total).toBe(p00.rollup!.agents);
		expect(picked.body.totals["inbox-only"]).toBeGreaterThan(0);
		const machine = (await json<Page<TreeNode>>("/tree")).body.items[0]!;
		expect(machine.selector).toBe("machine=studio");
		const kids = await json<Page<TreeNode>>(
			`/tree/${enc(machine.id)}/children?sort=name&limit=1`,
		);
		expect(kids.body.items[0]!.selector).toBe("machine=studio project=p00");
		const leaf = (
			await json<Page<TreeNode>>(
				`/tree/${enc(kids.body.items[0]!.id)}/children?sort=name&limit=1`,
			)
		).body.items[0]!;
		expect(leaf.selector).toBe(`id=${leaf.agent!.id}`);
		expect((await api("/tree?sort=sideways")).status).toBe(400);
	});

	test("a dry run breaks recipients down by machine", async () => {
		const dry = await post("/send", {
			to: "select:project=p01",
			body: "hi",
			dryRun: true,
		});
		expect(dry.body.breakdown).toEqual([
			{ machineId: service.machineId, machine: "studio", count: PER_PROJECT },
		]);
	});
});

describe("send as the user", () => {
	test("without a passkey session a send is the app's, never the user's", async () => {
		expect(
			(await post("/send", { ids: [extAgent.id], body: "unverified hello" }))
				.status,
		).toBe(200);
		const text = pushes.at(-1)!.text;
		expect(text).toStartWith(
			"[pulsar] Pulsar app on phone (not verified as your operator):",
		);
		expect(text).not.toContain("[human operator");
	});

	test("a held message keeps its own framing when a verified send follows", async () => {
		service.registry.setIdentity(extAgent, { inbound: "hold" });
		const before = pushes.length;
		try {
			expect(
				(await post("/send", { ids: [extAgent.id], body: "HELD unverified" }))
					.status,
			).toBe(200);
			expect(
				(await postAs("/send", { ids: [extAgent.id], body: "HELD verified" }))
					.status,
			).toBe(200);
		} finally {
			service.registry.setIdentity(extAgent, { inbound: "accept" });
		}
		await until(() => pushes.length >= before + 2);
		const text = (body: string) =>
			pushes.slice(before).find((p) => p.text.includes(body))!.text;
		expect(text("HELD unverified")).toStartWith(
			"[pulsar] Pulsar app on phone (not verified as your operator):",
		);
		expect(text("HELD verified")).toStartWith(
			`[human operator - ${OWNER}] HELD verified\n— via Pulsar from phone · reply: respond `,
		);
	});

	test("framed as the user's, pushed to a session that can take it", async () => {
		const r = await postAs("/send", {
			ids: [extAgent.id],
			body: "rebase on main before pushing",
			expectReply: true,
		});
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({
			dryRun: false,
			count: 1,
			totals: { sent: 1 },
		});
		const message = r.body.message as {
			id: string;
			fromId: string;
			fromName: string;
		};
		const text = pushes.at(-1)!.text;
		expect(text).toStartWith(
			`[human operator - ${OWNER}] rebase on main before pushing\n`,
		);
		expect(text).toContain("rebase on main before pushing");
		expect(text).toBe(
			`[human operator - ${OWNER}] rebase on main before pushing\n— via Pulsar from phone · waiting for your reply: respond ${message.id}`,
		);
		expect(message.fromId).toBe(`user:${OWNER}`);
		expect(message.fromName).toBe("user");

		const ext = [...service.sessions.forAgent(extAgent.id)][0]!;
		await service.handle(ext, "reply", { messageId: message.id, body: "done" });
		const receipts = await json<{
			totals: Record<string, number>;
			items: Array<{ agentId: string }>;
			replies: Array<{ body: string; replyTo: string }>;
		}>(`/messages/${message.id}/receipts`);
		expect(receipts.body.items[0]!.agentId).toBe(extAgent.id);
		expect(receipts.body.items[0]).toMatchObject({
			machine: "studio",
			reply: "done",
		});
		expect(receipts.body.replies.map((m) => m.body)).toEqual(["done"]);
	});

	test("dry run predicts receipts; a large send needs its token", async () => {
		service.registry.get("alpha:s400")!.inbound = "hold";
		try {
			const dry = await post("/send", {
				to: "select:project=p04",
				body: "hi",
				dryRun: true,
			});
			expect(dry.status).toBe(200);
			expect(dry.body).toMatchObject({
				dryRun: true,
				count: PER_PROJECT,
				machines: 1,
				totals: {
					wakes: 0,
					"inbox-only": PER_PROJECT - 1,
					held: 1,
					refuses: 0,
					queued: 0,
				},
			});
			expect((dry.body.preview as unknown[]).length).toBe(20);
			expect(
				(
					await post("/send", {
						to: "select:project=p04",
						dryRun: true,
						priority: "fyi",
					})
				).body.count,
			).toBe(PER_PROJECT);

			const unconfirmed = await post("/send", {
				to: "select:project=p04",
				body: "hi",
			});
			expect(unconfirmed.status).toBe(409);
			expect(errCodeOf(unconfirmed.body)).toBe("confirm");
			expect(typeof unconfirmed.body.resolveToken).toBe("string");

			const sent = await post("/send", {
				to: "select:project=p04",
				body: "hi",
				resolveToken: dry.body.resolveToken,
			});
			expect(sent.status).toBe(200);
			expect(sent.body).toMatchObject({
				count: PER_PROJECT,
				totals: { queued: 99, held: 1 },
			});
			expect((sent.body.receipts as unknown[]).length).toBe(50);

			const again = await post("/send", {
				to: "select:project=p04",
				body: "hi",
				resolveToken: dry.body.resolveToken,
			});
			expect(again.status).toBe(409);
			expect(errCodeOf(again.body)).toBe("stale_token");

			const id = (sent.body.message as { id: string }).id;
			const page = await json<{
				items: unknown[];
				total: number;
				nextCursor: string;
			}>(`/messages/${id}/receipts?limit=30`);
			expect(page.body.total).toBe(PER_PROJECT);
			expect(page.body.items).toHaveLength(30);
			const held = await json<{
				items: Array<{ agentId: string }>;
				total: number;
			}>(`/messages/${id}/receipts?state=held`);
			expect(held.body.items.map((r) => r.agentId)).toEqual(["alpha:s400"]);
		} finally {
			service.registry.get("alpha:s400")!.inbound = "accept";
		}
	});

	test("a match that drifted more than 5% since the dry run is a 409", async () => {
		const dry = await post("/send", {
			to: "select:project=p05",
			body: "x",
			dryRun: true,
		});
		const added = Array.from({ length: 10 }, () => addAgent("p05"));
		try {
			const drifted = await post("/send", {
				to: "select:project=p05",
				body: "x",
				resolveToken: dry.body.resolveToken,
			});
			expect(drifted.status).toBe(409);
			expect(errCodeOf(drifted.body)).toBe("drift");
			expect(drifted.body.count).toBe(PER_PROJECT + 10);
			added.push(addAgent("p05"));
			const ok = await post("/send", {
				to: "select:project=p05",
				body: "x",
				resolveToken: drifted.body.resolveToken,
			});
			expect(ok.status).toBe(200);
			expect(ok.body.count).toBe(PER_PROJECT + 11);
		} finally {
			for (const a of added) service.registry.markGone(a);
		}
	}, 15_000);

	test("a token is bound to its recipients spec", async () => {
		const dry = await post("/send", { to: "select:project=p06", dryRun: true });
		const other = await post("/send", {
			to: "select:project=p07",
			body: "x",
			resolveToken: dry.body.resolveToken,
		});
		expect(errCodeOf(other.body)).toBe("stale_token");
	});

	test("unprefixed pool selectors resolve in dryRun and real sends", async () => {
		const dry = await post("/send", {
			to: "project=p06",
			body: "ping",
			dryRun: true,
		});
		expect(dry.status).toBe(200);
		expect(dry.body.count).toBe(PER_PROJECT);
		const sent = await post("/send", {
			to: "project=p06",
			body: "ping",
			resolveToken: dry.body.resolveToken,
		});
		expect(sent.status).toBe(200);
		expect(sent.body.count).toBe(PER_PROJECT);
	});

	test("bad sends are 400/404s", async () => {
		for (const [body, status] of [
			[{ body: "x" }, 400],
			[{ to: "agent:a", ids: ["b"], body: "x" }, 400],
			[{ to: "agent:nobody-here", body: "x" }, 404],
			[{ ids: [extAgent.id], body: "  " }, 400],
			[{ to: "select:*", body: "x", extra: 1 }, 400],
		] as const)
			expect((await post("/send", body)).status).toBe(status);
		expect((await api("/send", { method: "POST", body: "{" })).status).toBe(
			400,
		);
	});

	test("receipts of messages the user did not send read as missing", async () => {
		const op = (await service.mailbox.send(service.registry.operator(), {
			to: `agent:${extAgent.id}`,
			body: "from the terminal",
			priority: "fyi",
			replyTo: null,
			expectReply: false,
		})) as { message: { id: string } };
		expect((await api(`/messages/${op.message.id}/receipts`)).status).toBe(404);
	});
});

describe("live updates", () => {
	test("watched receipts stream as the agent reads and replies", async () => {
		const sent = await post("/send", {
			ids: [extAgent.id],
			body: "status?",
			expectReply: true,
		});
		const messageId = (sent.body.message as { id: string }).id;
		const s = await openEvents();
		const ready = await s.wait((e) => e.event === "ready");
		await api(`/subscriptions/${ready.data.streamId as string}`, {
			method: "PUT",
			body: JSON.stringify({ receipts: [messageId, "not-a-message"] }),
		});
		const first = await s.wait(
			(e) => e.event === "receipts" && e.data.messageId === messageId,
		);
		expect(first.data).toMatchObject({ full: true, total: 1 });
		expect(
			(
				await s.wait(
					(e) => e.event === "receipts" && e.data.messageId === "not-a-message",
				)
			).data.missing,
		).toBe(true);
		const ext = [...service.sessions.forAgent(extAgent.id)][0]!;
		await service.handle(ext, "reply", { messageId, body: "green" });
		const replied = await s.wait(
			(e) =>
				e.event === "receipts" &&
				e.data.messageId === messageId &&
				e.data.full === false,
			5000,
		);
		expect(replied.data.items).toEqual([
			expect.objectContaining({ reply: "green" }),
		]);
		s.close();
	});

	test("subscribe, get coalesced rollups, resume with Last-Event-ID", async () => {
		const streams = http.hub.streamCount;
		const s = await openEvents();
		const ready = await s.wait((e) => e.event === "ready");
		expect(ready.data).toMatchObject({ resumed: false });
		expect(s.res.headers.get("content-type")).toContain("text/event-stream");
		expect(s.res.headers.get("cache-control")).toBe("no-store");
		const streamId = ready.data.streamId as string;
		const machine = (await json<Page<TreeNode>>("/tree")).body.items[0]!;
		const put = await api(`/subscriptions/${streamId}`, {
			method: "PUT",
			body: JSON.stringify({
				window: { group: "machines" },
				expanded: [machine.id],
				query: "status=busy",
			}),
		});
		expect(put.status).toBe(200);
		const snap = await s.wait(
			(e) => e.event === "tree" && e.data.full === true,
		);
		expect((snap.data.items as TreeNode[])[0]!.rollup!.busy).toBe(0);
		await s.wait((e) => e.event === "children" && e.data.full === true);
		await s.wait((e) => e.event === "query" && e.data.full === true);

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
		await new Promise((r) => setTimeout(r, 150));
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
		await new Promise((r) => setTimeout(r, 50));
		service.registry.setStatus(service.registry.get("delta:s803")!, "busy");
		await new Promise((r) => setTimeout(r, 150));
		const back = await openEvents(lastId);
		const resumed = await back.wait((e) => e.event === "ready");
		expect(resumed.data).toMatchObject({ resumed: true, streamId });
		expect(resumed.id).toBe(lastId);
		const missed = await back.wait((e) => e.event === "tree");
		expect((missed.data.items as TreeNode[])[0]!.rollup!.busy).toBe(4);
		expect(missed.data.full).toBe(false);
		back.close();
		for (const id of ["alpha:s800", "beta:s801", "gamma:s802", "delta:s803"])
			service.registry.setStatus(service.registry.get(id)!, "idle");
	});

	test("needs-you reaches subscribers at once, not on the tick", async () => {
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
	});

	test("an unknown or stale Last-Event-ID starts over with a gap", async () => {
		const s = await openEvents(`${http.hub.bootId}.nosuchstream.5`);
		await s.wait((e) => e.event === "ready" && e.data.resumed === false);
		await s.wait((e) => e.event === "gap" && e.data.reason === "expired");
		s.close();
		const old = await openEvents("oldboot.x.1");
		await old.wait((e) => e.event === "gap");
		old.close();
	});

	test("subscriptions need a live stream of the same user", async () => {
		const putSub = (path: string, body: unknown) =>
			api(path, { method: "PUT", body: JSON.stringify(body) });
		expect((await putSub("/subscriptions/nope", {})).status).toBe(404);
		const retired = await putSub("/subscriptions/nope?ifOpen=1", {});
		expect(retired.status).toBe(200);
		expect(await retired.json()).toEqual({ ok: false });
		expect(
			(await putSub("/subscriptions/nope", { window: { group: "planets" } }))
				.status,
		).toBe(400);
	});

	test("EventSource from the same origin needs no custom header", async () => {
		const ac = new AbortController();
		const res = await fetch(`${base}/api/v1/events`, {
			headers: { "Sec-Fetch-Site": "same-origin" },
			signal: ac.signal,
		});
		expect(res.status).toBe(200);
		ac.abort();
		expect((await fetch(`${base}/api/v1/events`)).status).toBe(403);
	});
});

describe("event hub", () => {
	const EMPTY_SUB = {
		expanded: [],
		window: null,
		session: null,
		query: null,
		results: null,
		receipts: [],
	};

	test("a client that falls behind gets a gap instead of an unbounded queue", async () => {
		try {
			await withHub(
				{ coalesceMs: 5, queueMax: 4 },
				async (hub, readChunk, first) => {
					expect(first).toContain("event: ready");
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
						await new Promise((r) => setTimeout(r, 15));
					}
					let text = "";
					for (
						let chunk = await readChunk(200);
						chunk !== null;
						chunk = await readChunk(200)
					)
						text += chunk;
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
	});

	test("watched receipts recompute only when messages or receipts changed", async () => {
		const sent = await post("/send", { ids: ["alpha:s0"], body: "hi" });
		const messageId = (sent.body.message as { id: string }).id;
		const original = service.app.receipts.bind(service.app);
		let computed = 0;
		service.app.receipts = (
			...args: Parameters<typeof service.app.receipts>
		) => {
			computed++;
			return original(...args);
		};
		try {
			await withHub({ coalesceMs: 5 }, async (hub, _reader, first) => {
				const streamId = /"streamId":"([^"]+)"/.exec(first)![1]!;
				hub.setSubscription(streamId, OWNER, {
					...EMPTY_SUB,
					receipts: [messageId],
				});
				await new Promise((r) => setTimeout(r, 50));
				const settled = computed;
				await new Promise((r) => setTimeout(r, 150));
				expect(computed).toBe(settled);
				service.store.markRead("alpha:s0", [messageId], Date.now());
				await new Promise((r) => setTimeout(r, 50));
				expect(computed).toBeGreaterThan(settled);
			});
		} finally {
			service.app.receipts = original;
		}
	});

	test("one login holds a bounded number of streams; the oldest go first", () => {
		const hub = new EventHub(service, { maxStreamsPerLogin: 3 });
		const bodies = Array.from({ length: 6 }, () => hub.open(OWNER, null));
		expect(hub.streamCount).toBe(3);
		hub.open("other@example.com", null);
		expect(hub.streamCount).toBe(4);
		for (const b of bodies) void b.cancel().catch(() => {});
		hub.stop();
	});

	test("another user cannot take over a stream", () => {
		const hub = new EventHub(service);
		void hub.open(OWNER, null).cancel();
		expect(
			hub.setSubscription("whatever", "other@example.com", EMPTY_SUB),
		).toBe(false);
		hub.stop();
	});
});

describe("passkey sessions", () => {
	test("hello reports the session; list, revoke; a revoked token is plain again", async () => {
		const token = await startSession();
		const auth = { Authorization: `Bearer ${token}` };
		const s = (await json<Hello>("/hello", { headers: auth })).body.session!;
		expect(s.device).toBe("MacBook");
		expect(s.expiresAt - s.createdAt).toBe(12 * 3600_000);
		expect((await json<Hello>("/hello")).body.session).toBeNull();
		expect(
			(
				await json<Hello>("/hello", {
					headers: { Authorization: "Bearer not-a-token" },
				})
			).body.session,
		).toBeNull();
		expect(
			(
				await json<{ sessions: { id: string }[] }>("/sessions")
			).body.sessions.map((x) => x.id),
		).toContain(s.id);
		expect((await post(`/sessions/${s.id}/revoke`, {})).status).toBe(401);
		expect(
			(
				await json(`/sessions/${s.id}/revoke`, {
					method: "POST",
					body: "{}",
					headers: auth,
				})
			).status,
		).toBe(200);
		expect(
			(await json<Hello>("/hello", { headers: auth })).body.session,
		).toBeNull();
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
	});
});

describe("queue strip", () => {
	test("lists, streams and withdraws what waits for an agent; another sender's needs a session", async () => {
		const agent = addAgent("zz-queue");
		const sent = await post("/send", {
			ids: [agent.id],
			body: "when you get a moment",
		});
		const messageId = (sent.body.message as { id: string }).id;
		const list = await json<{ items: { messageId: string; mine: boolean }[] }>(
			`/agents/${enc(agent.id)}/queue`,
		);
		expect(list.status).toBe(200);
		expect(list.body.items).toEqual([
			expect.objectContaining({ messageId, mine: true, state: "next-turn" }),
		]);

		const s = await openEvents();
		const ready = await s.wait((e) => e.event === "ready");
		await api(`/subscriptions/${ready.data.streamId as string}`, {
			method: "PUT",
			body: JSON.stringify({ queue: [agent.id] }),
		});
		await s.wait(
			(e) =>
				e.event === "queue" &&
				e.data.agentId === agent.id &&
				(e.data.items as unknown[]).length === 1,
		);
		const q = `/agents/${enc(agent.id)}/queue/${messageId}`;
		expect((await post(`${q}/edit`, {})).status).toBe(400);
		const w = await post(`${q}/withdraw`, {});
		expect(w.status).toBe(200);
		expect(w.body.receipt).toMatchObject({ state: "withdrawn" });
		await s.wait(
			(e) =>
				e.event === "queue" &&
				e.data.agentId === agent.id &&
				(e.data.items as unknown[]).length === 0,
			5000,
		);
		s.close();

		const other = await service.mailbox.send(extAgent, {
			to: `agent:${agent.id}`,
			body: "from the pi agent",
			priority: "normal",
			replyTo: null,
			expectReply: false,
		});
		const q2 = `/agents/${enc(agent.id)}/queue/${other.message.id}`;
		const refused = await post(`${q2}/withdraw`, {});
		expect(refused.status).toBe(401);
		expect(errCodeOf(refused.body)).toBe("session_required");
		expect((await postAs(`${q2}/edit`, { body: "x" })).status).toBe(403);
		const ok = await postAs(`${q2}/withdraw`, {});
		expect(ok.status).toBe(200);
		expect(ok.body.receipt).toMatchObject({ state: "withdrawn" });
	});
});
