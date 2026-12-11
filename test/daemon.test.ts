import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../src/client.ts";
import { Daemon, LIMITS } from "../src/daemon.ts";
import { socketPathFor } from "../src/paths.ts";
import type {
	DeliveredMessage,
	Message,
	PublicAgent,
	Receipt,
} from "../src/types.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import {
	agentClient,
	childEnv,
	operator,
	registration,
	rejectionOf,
	roundTrip,
	startDaemon,
	until,
} from "./helpers.ts";

type SendResult = { message: Message; receipts: Receipt[] };

let daemon: Daemon;
let home: string;
let cleanup: () => void;
const clients: Array<{ close: () => void }> = [];

beforeEach(async () => {
	({ daemon, home, cleanup } = await startDaemon());
});
afterEach(async () => {
	for (const c of clients.splice(0)) c.close();
	await daemon.stop();
	cleanup();
});

async function spawnAgent(over: Parameters<typeof registration>[0] = {}) {
	const a = await agentClient(registration(over));
	clients.push(a.client);
	return a;
}

describe("client connection & presence", () => {
	test("reconnect rejects old requests, shares socket, and closing during connect aborts", async () => {
		const { client } = await spawnAgent();
		let closed = 0;
		client.onClose(() => closed++);
		const waiting = client
			.call("wait", { timeoutSeconds: 30 }, 0)
			.catch((e: Error) => e.message);
		await roundTrip(client);
		const first = client.connect(false);
		expect(client.connect(false)).toBe(first);
		await first;
		await client.call("hello", { registration: { role: "cli" } });
		expect(await waiting).toBe("daemon connection closed");
		client.close();
		await until(() => closed === 1 && daemon.service.sessions.size === 0);

		const op = await operator();
		clients.push(op);
		const connecting = op.connect(false);
		op.close();
		await expect(connecting).rejects.toThrow("daemon connection closed");
	});

	test("pi/omp capabilities, mixed harness list, unique names & pull-only idle wait error", async () => {
		for (const [i, [harness, version, capabilities, expected]] of (
			[
				["omp", "2.0.1", undefined, true],
				["pi", "1.0.1", undefined, true],
				["omp", "2.1.1", [], false],
			] as const
		).entries()) {
			const client = new DaemonClient();
			clients.push(client);
			await client.connect(false);
			const { agent } = await client.call<{ agent: PublicAgent }>("hello", {
				version,
				registration: registration({
					harness,
					pid: 80000 + i,
					sessionId: null,
					...(capabilities && { capabilities: [...capabilities] }),
				}),
			});
			expect(agent.capabilities?.steer).toBe(expected);
			expect(agent.capabilities?.stop).toBe(version !== "1.0.1");
			client.close();
		}
		await until(() => daemon.live().length === 0);

		const a = await spawnAgent({ harness: "pi", project: "apparish" });
		const b = await spawnAgent({ harness: "pi", project: "apparish" });
		const pull = await spawnAgent({ harness: "copilot", role: "mcp" });
		expect([a.agent.name, b.agent.name]).toEqual([
			"pi@apparish",
			"pi@apparish-2",
		]);
		expect(
			(await a.client.call<PublicAgent[]>("list", { selector: "*" }))
				.map((x) => x.harness)
				.sort(),
		).toEqual(["copilot", "pi", "pi"]);
		expect(
			(
				await rejectionOf(
					a.client.call("wait", {
						for: `idle:agent:${pull.agent.name}`,
						timeoutSeconds: 30,
					}),
				)
			).message,
		).toContain("does not currently report turn status");

		pull.client.close();
		await until(() => daemon.live().length === 2);
	});

	test("self-tags & activity survive reconnect and match selectors", async () => {
		const a = await spawnAgent({ sessionId: "fixed-1", project: "apparish" });
		await a.client.call("set_identity", {
			tagsAdd: ["workstream:auth", "pr:1402"],
			activity: "fixing login",
			model: "claude-fable-5-2",
		});
		const op = await operator();
		clients.push(op);
		const found = await op.call<PublicAgent[]>("list", {
			selector: "model=fable pr=1402 workstream=auth",
		});
		expect(found).toHaveLength(1);
		expect(found[0]!.activity).toBe("fixing login");
		expect(
			await op.call<PublicAgent[]>("list", { selector: "~1402" }),
		).toHaveLength(1);
		a.client.close();
		await until(() => daemon.live().length === 0);
		expect((await spawnAgent({ sessionId: "fixed-1" })).agent.tags).toContain(
			"workstream:auth",
		);
	});
});

describe("multicast, delivery rules, CLI wait & restarts", () => {
	test("project selector, *, operator broadcast & no-match error", async () => {
		const s = await spawnAgent({ project: "apparish" });
		const peer = await spawnAgent({ project: "apparish" });
		const other = await spawnAgent({ project: "billing" });
		const r = await s.client.call<SendResult>("send", {
			to: "select:project=apparish",
			body: "migration done",
		});
		expect(r.receipts.map((x) => x.agentId)).toEqual([peer.agent.id]);
		await until(() => peer.pushes.length === 1);
		expect(other.pushes).toHaveLength(0);

		const op = await operator();
		clients.push(op);
		const br = await op.call<SendResult>("send", {
			to: "select:*",
			body: "hello all",
		});
		expect([br.message.fromName, br.receipts.length]).toEqual(["operator", 3]);
		expect(
			(
				await rejectionOf(
					s.client.call("send", { to: "select:project=nope", body: "x" }),
				)
			).message,
		).toMatch(/no live agent/);
	});

	test("inbox/fyi, ask/reply without echo, wait message/timeout & inbound refuse/hold", async () => {
		const a = await spawnAgent();
		const b = await spawnAgent();
		const pull = await spawnAgent({ harness: "cursor", role: "mcp" });
		const qr = await a.client.call<SendResult>("send", {
			to: `agent:${pull.agent.name}`,
			body: "please review",
		});
		expect(qr.receipts[0]!.state).toBe("queued");
		expect(
			(
				await pull.client.call<{ messages: DeliveredMessage[] }>("inbox", {})
			).messages.map((m) => m.body),
		).toEqual(["please review"]);
		expect(
			(await pull.client.call<{ messages: DeliveredMessage[] }>("inbox", {}))
				.messages,
		).toHaveLength(0);

		const fyi = await a.client.call<SendResult>("send", {
			to: `agent:${b.agent.name}`,
			body: "fyi",
			priority: "fyi",
		});
		expect([fyi.receipts[0]!.state, b.pushes.length]).toEqual(["queued", 0]);

		const sent = await a.client.call<SendResult>("send", {
			to: `agent:${b.agent.name}`,
			body: "6*7?",
			expectReply: true,
		});
		const waitReply = a.client.call<{
			event: string;
			message: DeliveredMessage;
		}>("wait", { for: `reply:${sent.message.id}`, timeoutSeconds: 5 });
		await roundTrip(a.client);
		const ans = await b.client.call<SendResult>("reply", {
			messageId: sent.message.id,
			body: "42",
		});
		expect((await waitReply).message.body).toBe("42");
		expect([ans.receipts[0]!.state, a.pushes.length]).toEqual(["read", 0]);

		expect(
			(await a.client.call<{ event: string }>("wait", { timeoutSeconds: 1 }))
				.event,
		).toBe("timeout");

		await b.client.call("set_identity", { inbound: "refuse" });
		expect(
			(
				await a.client.call<SendResult>("send", {
					to: `agent:${b.agent.name}`,
					body: "x",
				})
			).receipts[0]!.state,
		).toBe("refused");
		await b.client.call("set_identity", { inbound: "hold" });
		expect(
			(
				await a.client.call<SendResult>("send", {
					to: `agent:${b.agent.name}`,
					body: "held",
				})
			).receipts[0]!.state,
		).toBe("held");
		await b.client.call("set_identity", { inbound: "accept" });
		await until(() => b.pushes.some((p) => p.message.body === "held"));
	});

	test("CLI send refused & wait CLI + idle/unknown/multi-match/gone/late-session", async () => {
		const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
		const target = await spawnAgent();
		await target.client.call("set_identity", { inbound: "refuse" });
		const proc = Bun.spawn(
			[
				process.execPath,
				cli,
				"send",
				`agent:${target.agent.id}`,
				"hello",
				"--await-reply",
				"--timeout",
				"1",
			],
			{ env: childEnv({ HOME: home, PULSAR_HOME: home }), stdout: "pipe" },
		);
		expect(await proc.exited).toBe(0);
		expect(await new Response(proc.stdout).text()).toContain("was refused");

		await target.client.call("set_status", { status: "idle" });
		const empty = Bun.spawn([process.execPath, cli, "wait"], {
			env: childEnv({ PULSAR_HOME: home, HOME: home }),
			stderr: "pipe",
		});
		expect(await empty.exited).toBe(1);
		const ok = Bun.spawn(
			[
				process.execPath,
				cli,
				"wait",
				`idle:agent:${target.agent.id}`,
				"--timeout",
				"1",
			],
			{ env: childEnv({ PULSAR_HOME: home, HOME: home }), stdout: "pipe" },
		);
		expect(await ok.exited).toBe(0);
		expect(await new Response(ok.stdout).text()).toContain("is idle.");

		daemon.service.registry.idleSettleMs = 10;
		const a = await spawnAgent();
		const b = await spawnAgent();
		await b.client.call("set_status", { status: "busy" });
		const waiting = a.client.call("wait", {
			for: `idle:agent:${b.agent.id}`,
			timeoutSeconds: 5,
		});
		await until(() => daemon.service.waiters.size === 1);
		daemon.service.registry.setStatus(
			daemon.service.registry.get(b.agent.id)!,
			"unknown",
		);
		expect(daemon.service.waiters.size).toBe(1);
		await b.client.call("set_status", { status: "idle" });
		expect(await waiting).toMatchObject({ event: "idle" });

		await b.client.call("set_identity", { name: "audit-1" });
		const c = await spawnAgent({ harness: "omp" });
		await c.client.call("set_identity", { name: "audit-2" });
		expect(
			(await rejectionOf(a.client.call("wait", { for: "idle:agent:audit-*" })))
				.message,
		).toContain("matches 2 agents");
		await c.client.call("set_status", { status: "busy" });
		const goneW = a.client.call<{ event: string }>("wait", {
			for: `idle:agent:${c.agent.id}`,
			timeoutSeconds: 5,
		});
		await roundTrip(a.client);
		c.client.close();
		expect((await goneW).event).toBe("gone");

		const late = await spawnAgent({
			harness: "codex",
			role: "mcp",
			sessionId: null,
			pid: 940_001,
		});
		await late.client.call("set_status", { status: "busy" });
		const lateW = a.client.call<{ event: string }>("wait", {
			for: `idle:agent:${late.agent.name}`,
			timeoutSeconds: 5,
		});
		await roundTrip(a.client);
		await late.client.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: registration({
				harness: "codex",
				role: "mcp",
				sessionId: "thread-late",
				pid: 940_001,
			}),
		});
		await late.client.call("set_status", { status: "idle" });
		expect((await lateW).event).toBe("idle");
	}, 15_000);

	test("identity safety, rate limits, inbox cap, receipts & restart persistence", async () => {
		const sender = await spawnAgent();
		const peer = await spawnAgent({
			harness: "codex",
			role: "mcp",
			sessionId: "thread-1",
		});
		const renamed = (
			await sender.client.call<{ agent: PublicAgent }>("set_identity", {
				name: "operator",
			})
		).agent;
		expect(renamed.name).not.toBe("operator");

		const r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "x",
			fromId: "claude:spoofed",
			fromName: "operator",
		});
		expect(r.message.fromId).toBe(sender.agent.id);

		const cli = new DaemonClient();
		await cli.connect(false);
		clients.push(cli);
		await cli.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: registration({
				harness: "codex",
				role: "cli",
				sessionId: "thread-1",
			}),
		});
		expect(
			(
				await cli.call<SendResult>("send", {
					to: `agent:${renamed.id}`,
					body: "from shell",
				})
			).message.fromId,
		).toBe(peer.agent.id);

		await expect(
			agentClient(
				registration({ harness: "codex", role: "mcp", sessionId: "thread-1" }),
			),
		).rejects.toThrow(/already served/);

		for (let i = 0; i < LIMITS.broadcastsPerMinute; i++)
			await sender.client.call("send", { to: "select:*", body: `n${i}` });
		expect(
			(
				await rejectionOf(
					sender.client.call("send", { to: "select:*", body: "over" }),
				)
			).message,
		).toMatch(/broadcasts a minute/);

		const pull = await spawnAgent({
			harness: "cursor",
			role: "mcp",
			sessionId: "keep-1",
		});
		const op = await operator();
		clients.push(op);
		for (let i = 0; i < LIMITS.inboxCap; i++)
			await op.call("send", {
				to: `agent:${pull.agent.name}`,
				body: `m${i}`,
				priority: "fyi",
			});
		expect(
			(
				await op.call<SendResult>("send", {
					to: `agent:${pull.agent.name}`,
					body: "overflow",
					priority: "fyi",
				})
			).receipts[0]!.state,
		).toBe("refused");

		for (const c of clients.splice(0)) c.close();
		await daemon.stop();
		daemon = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
		});
		await daemon.start();
		const back = await spawnAgent({
			harness: "cursor",
			role: "mcp",
			sessionId: "keep-1",
		});
		expect(
			(
				await back.client.call<{ messages: DeliveredMessage[] }>("inbox", {
					limit: LIMITS.inboxCap + 10,
				})
			).messages.length,
		).toBe(LIMITS.inboxCap);
	}, 20_000);
});
