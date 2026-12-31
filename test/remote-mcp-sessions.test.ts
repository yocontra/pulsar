import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { join } from "node:path";
import type { CreateRemoteMcpTokenInput } from "../src/remote-mcp/tokens.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import type { Message } from "../src/types.ts";
import { until, withTempDir } from "./helpers.ts";

mock.module("node:dns/promises", () => ({
	lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));
const { RemoteMcpTransport } = await import("../src/transport/remote-mcp.ts");
type Transport = InstanceType<typeof RemoteMcpTransport>;

const HOOK = "https://hooks.example.com/wake";
const SECRET = `whsec_${Buffer.from("0123456789abcdef").toString("base64")}`;
const realFetch = globalThis.fetch;
let hooks: { headers: Headers; body: Record<string, unknown> }[] = [];

beforeAll(() => {
	globalThis.fetch = (async (input: string | URL | Request, init) => {
		if (!String(input).startsWith("https://hooks."))
			return realFetch(input, init);
		hooks.push({
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body)),
		});
		return new Response(null, { status: 204 });
	}) as typeof fetch;
});
afterAll(() => {
	globalThis.fetch = realFetch;
});
beforeEach(() => {
	hooks = [];
});

function rpc(
	transport: Transport,
	token: string,
	method: string,
	params: Record<string, unknown> = {},
	session?: string,
) {
	return fetch(transport.url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			...(session ? { "Mcp-Session-Id": session } : {}),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
}

/** Starts a session and calls a tool, which puts the peer online. */
async function connect(transport: Transport, token: string) {
	const init = await rpc(transport, token, "initialize", {
		protocolVersion: "2025-11-25",
	});
	const session = init.headers.get("mcp-session-id")!;
	const call = await rpc(
		transport,
		token,
		"tools/call",
		{ name: "list_agents", arguments: {} },
		session,
	);
	expect(call.status).toBe(200);
	await call.text();
	return session;
}

async function toolNames(transport: Transport, token: string) {
	const res = await rpc(transport, token, "tools/list");
	const json = (await res.json()) as { result: { tools: { name: string }[] } };
	return json.result.tools.map((t) => t.name);
}

function sender(service: PulsarService) {
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: new AbortController().signal,
		emit: () => {},
	};
	service.attach(caller);
	service.setRole(caller, "mcp");
	service.registerAgent(caller, {
		role: "mcp",
		harness: "claude-code",
		sessionId: "sender",
		pid: process.pid,
		cwd: null,
		project: null,
		branch: null,
		name: "sender",
		tags: [],
		capabilities: [],
	});
	return async (to: string, body: string) =>
		(
			(await service.handle(caller, "send", { to: `agent:${to}`, body })) as {
				message: Message;
			}
		).message;
}

/** Makes every session older than the idle limit, then runs the sweep. */
function sweepOld(transport: Transport) {
	const internals = transport as unknown as {
		sessions: Map<string, { lastActivity: number }>;
		sweepIdle(): void;
	};
	for (const s of internals.sessions.values()) s.lastActivity = 0;
	internals.sweepIdle();
}

const withRemote = (
	run: (ctx: {
		service: PulsarService;
		transport: Transport;
		restart(): Promise<{ service: PulsarService; transport: Transport }>;
	}) => Promise<void>,
) =>
	withTempDir("pulsar-remote-sessions-", async (dir) => {
		let stop = async () => {};
		const start = async () => {
			const store = new Store(join(dir, "db"));
			const service = new PulsarService({
				store,
				machine: "home",
				scan: false,
			});
			const transport = new RemoteMcpTransport(service, { port: 0 });
			await transport.listen();
			service.onRemoteMcpRevoke = (id) => transport.revokeTokenSessions(id);
			stop = async () => {
				await transport.close();
				service.stop();
				store.close();
			};
			return { service, transport };
		};
		try {
			await run({
				...(await start()),
				restart: async () => {
					await stop();
					return start();
				},
			});
		} finally {
			await stop();
		}
	});

const hosted = (service: PulsarService, name = "grok") =>
	service.remoteMcpTokens.create({
		name,
		harness: "grok-bot",
		webhookUrl: HOOK,
		webhookSecret: SECRET,
	});

test("a message wakes a webhook peer after its idle session ends and after a restart", () =>
	withRemote(async ({ service, transport, restart }) => {
		const peer = hosted(service);
		await connect(transport, peer.token);
		sweepOld(transport);
		await Bun.sleep(20);
		await sender(service)("grok", "after idle");
		await until(() => hooks.length === 1);

		const next = await restart();
		await sender(next.service)("grok", "after restart");
		await until(() => hooks.length === 2);

		next.service.remoteMcpTokens.revoke("grok");
		next.service.onRemoteMcpRevoke(peer.record.id);
		await sender(next.service)("grok", "after revoke").catch(() => {});
		await Bun.sleep(50);
		expect(hooks).toHaveLength(2);
	}));

test("the idle sweep keeps a session with an open SSE stream", () =>
	withRemote(async ({ service, transport }) => {
		const peer = service.remoteMcpTokens.create({ name: "listener" });
		const session = await connect(transport, peer.token);
		const stop = new AbortController();
		const stream = await fetch(transport.url, {
			headers: {
				Authorization: `Bearer ${peer.token}`,
				"Mcp-Session-Id": session,
			},
			signal: stop.signal,
		});
		expect(stream.status).toBe(200);
		sweepOld(transport);
		const alive = await rpc(transport, peer.token, "ping", {}, session);
		expect(alive.status).toBe(200);
		stop.abort();
		await until(() => {
			sweepOld(transport);
			return (
				(transport as unknown as { sessions: Map<string, unknown> }).sessions
					.size === 0
			);
		});
	}));

test("one message sends one webhook, with the message text and time", () =>
	withRemote(async ({ service, transport }) => {
		const peer = hosted(service);
		await connect(transport, peer.token);
		await connect(transport, peer.token);
		const message = await sender(service)("grok", "please review");
		await until(() => hooks.length > 0);
		await Bun.sleep(50);
		expect(hooks).toHaveLength(1);
		expect(hooks[0]!.body).toMatchObject({
			event: "pulsar.message",
			messageId: message.id,
			text: "please review",
			sentAt: message.createdAt,
			priority: message.priority,
		});
		expect(hooks[0]!.headers.get("webhook-id")).toStartWith("msg_");
	}));

test("a new pairing ends the old sessions of that name and no others", () =>
	withRemote(async ({ service, transport }) => {
		const redirectUri = "https://claude.ai/api/mcp/auth_callback";
		const verifier = "pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
		const challenge = new Bun.CryptoHasher("sha256")
			.update(verifier)
			.digest("base64url");
		const base = transport.url.replace(/\/mcp$/, "");
		const register = async () =>
			(
				(await (
					await fetch(`${base}/oauth/register`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							client_name: "Client",
							redirect_uris: [redirectUri],
						}),
					})
				).json()) as { client_id: string }
			).client_id;
		const pair = async (clientId: string, spec: CreateRemoteMcpTokenInput) => {
			const { code } = service.remoteMcpOAuth.createPairing(spec);
			const approved = await fetch(`${base}/oauth/authorize`, {
				method: "POST",
				body: new URLSearchParams({
					response_type: "code",
					client_id: clientId,
					redirect_uri: redirectUri,
					code_challenge: challenge,
					code_challenge_method: "S256",
					pairing_code: code,
				}),
				redirect: "manual",
			});
			const issued = await fetch(`${base}/oauth/token`, {
				method: "POST",
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: new URL(approved.headers.get("location")!).searchParams.get(
						"code",
					)!,
					client_id: clientId,
					redirect_uri: redirectUri,
					code_verifier: verifier,
				}),
			});
			return ((await issued.json()) as { access_token: string }).access_token;
		};
		const live = () =>
			(transport as unknown as { sessions: Map<string, unknown> }).sessions;

		const other = service.remoteMcpTokens.create({ name: "other" });
		const otherSession = await connect(transport, other.token);
		const client = await register();
		const trusted = await pair(client, {
			name: "duet",
			allowManage: true,
			webhookUrl: HOOK,
		});
		const old = await connect(transport, trusted);
		expect(await toolNames(transport, trusted)).toContain("manage_agent");

		const limited = await pair(client, { name: "duet" });
		const refused = await rpc(transport, limited, "tools/list", {}, old);
		expect(refused.status).toBe(404);
		expect(await toolNames(transport, limited)).not.toContain("manage_agent");
		await connect(transport, limited);
		await sender(service)("duet", "no webhook now");
		await Bun.sleep(50);
		expect(hooks).toHaveLength(0);

		const before = await connect(transport, limited);
		await pair(await register(), { name: "duet" });
		expect(live().has(before)).toBe(false);
		const kept = await rpc(transport, other.token, "ping", {}, otherSession);
		expect(kept.status).toBe(200);
	}));
