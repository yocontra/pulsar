import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../src/client.ts";
import type { Daemon } from "../src/daemon.ts";
import { LIMITS } from "../src/daemon.ts";
import { socketPathFor } from "../src/paths.ts";
import type {
	DeliveredMessage,
	Message,
	PublicAgent,
	Receipt,
} from "../src/types.ts";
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

describe("client connection lifecycle", () => {
	test("a reconnect rejects old requests and simultaneous reconnects share one socket", async () => {
		const { client } = await spawnAgent();
		let closed = 0;
		client.onClose(() => {
			closed++;
		});
		const waiting = client
			.call("wait", { timeoutSeconds: 30 }, 0)
			.catch((e: Error) => e.message);
		await roundTrip(client);

		const first = client.connect(false);
		expect(client.connect(false)).toBe(first);
		await first;
		await client.call("hello", { registration: { role: "cli" } });
		await roundTrip(client);
		expect(await waiting).toBe("daemon connection closed");
		expect(closed).toBe(0);
		client.close();
		expect(client.connected).toBe(false);
		await until(() => closed === 1 && daemon.service.sessions.size === 0);
	});

	test("closing during connect does not reopen the client", async () => {
		const client = await operator();
		clients.push(client);
		const connecting = client.connect(false);
		client.close();
		await expect(connecting).rejects.toThrow("daemon connection closed");
		expect(client.connected).toBe(false);
	});
});

describe("presence (goal 1)", () => {
	test("published pi and omp extensions retain steering when they reconnect without capability flags", async () => {
		for (const [index, [harness, version, capabilities, expected]] of (
			[
				["omp", "2.0.1", undefined, true],
				["pi", "1.0.1", undefined, true],
				["omp", "2.1.1", [], false],
				["pi", "9.0.0", undefined, false],
			] as const
		).entries()) {
			const client = new DaemonClient();
			clients.push(client);
			await client.connect(false);
			const { agent } = await client.call<{ agent: PublicAgent }>("hello", {
				version,
				registration: registration({
					harness,
					pid: 80000 + index,
					sessionId: null,
					...(capabilities && { capabilities: [...capabilities] }),
				}),
			});
			const [row] = await client.call<PublicAgent[]>("list", {
				selector: agent.id,
			});
			expect(agent.capabilities).toEqual(row?.capabilities);
			expect(row?.capabilities?.steer).toBe(expected);
			expect(row?.capabilities?.stop).toBe(version !== "1.0.1");
			if (version === "1.0.1")
				expect(
					(await daemon.service.interrupts.stop({ kind: "terminal" }, agent.id))
						.result,
				).toBe("unsupported");
			expect(row?.capabilities?.inbox).toBe(false);
		}
	});
	test("one list across harnesses", async () => {
		await spawnAgent({ harness: "pi", project: "apparish" });
		await spawnAgent({ harness: "omp", project: "apparish" });
		await spawnAgent({ harness: "codex", project: "billing", role: "mcp" });
		const op = await operator();
		clients.push(op);
		const all = await op.call<PublicAgent[]>("list", { selector: "*" });
		expect(all.map((a) => a.harness).sort()).toEqual(["codex", "omp", "pi"]);
	});

	test("a pull-only session reports its inbox and explains an unobservable idle wait", async () => {
		const { agent } = await spawnAgent({ harness: "copilot", role: "mcp" });
		const source = await spawnAgent();
		const entries = await source.client.call<PublicAgent[]>("list", {
			selector: agent.id,
		});
		expect(entries[0]?.capabilities).toMatchObject({
			surface: "attached",
			inbox: true,
			wake: false,
			status: false,
		});
		expect(
			(
				await rejectionOf(
					source.client.call("wait", {
						for: `idle:agent:${agent.name}`,
						timeoutSeconds: 30,
					}),
				)
			).message,
		).toContain("does not currently report turn status");
	});

	test("names are unique and readable", async () => {
		const a = await spawnAgent({ harness: "pi", project: "apparish" });
		const b = await spawnAgent({ harness: "pi", project: "apparish" });
		expect(a.agent.name).toBe("pi@apparish");
		expect(b.agent.name).toBe("pi@apparish-2");
	});

	test("an agent that disconnects is gone", async () => {
		const a = await spawnAgent();
		const op = await operator();
		clients.push(op);
		a.client.close();
		await until(() => daemon.live().length === 0);
		expect(await op.call<PublicAgent[]>("list", {})).toHaveLength(0);
	});
});

describe("tags (goal 2)", () => {
	test("self-tags are visible to others and survive a reconnect", async () => {
		const a = await spawnAgent({ sessionId: "fixed-1" });
		await a.client.call("set_identity", {
			tagsAdd: ["workstream:auth"],
			activity: "fixing login",
		});
		const op = await operator();
		clients.push(op);
		const found = await op.call<PublicAgent[]>("list", {
			selector: "workstream=auth",
		});
		expect(found).toHaveLength(1);
		expect(found[0]!.activity).toBe("fixing login");

		a.client.close();
		await until(() => daemon.live().length === 0);
		const again = await spawnAgent({ sessionId: "fixed-1" });
		expect(again.agent.tags).toContain("workstream:auth");
	});
});

describe("multicast and broadcast (goals 3, 4)", () => {
	test("send to project=x reaches only that project", async () => {
		const sender = await spawnAgent({ project: "apparish" });
		const peer = await spawnAgent({ project: "apparish" });
		const other = await spawnAgent({ project: "billing" });
		const r = await sender.client.call<SendResult>("send", {
			to: "select:project=apparish",
			body: "migration done",
		});
		expect(r.receipts.map((x) => x.agentId)).toEqual([peer.agent.id]);
		await until(() => peer.pushes.length === 1);
		expect(peer.pushes[0]!.text).toContain("migration done");
		expect(peer.pushes[0]!.text).toContain("\n— agent · ");
		expect(other.pushes).toHaveLength(0);
	});

	test("* reaches every other agent", async () => {
		const sender = await spawnAgent({ project: "a" });
		const b = await spawnAgent({ project: "b" });
		const c = await spawnAgent({ project: "c", harness: "omp" });
		const r = await sender.client.call<SendResult>("send", {
			to: "select:*",
			body: "main is frozen",
		});
		expect(r.message.to).toBe("select:*");
		expect(r.receipts).toHaveLength(2);
		await until(() => b.pushes.length === 1 && c.pushes.length === 1);
		expect(sender.pushes).toHaveLength(0);
	});

	test("operator can broadcast from the CLI", async () => {
		const b = await spawnAgent();
		const op = await operator();
		clients.push(op);
		const r = await op.call<SendResult>("send", {
			to: "select:*",
			body: "hello all",
		});
		expect(r.message.fromName).toBe("operator");
		await until(() => b.pushes.length === 1);
	});

	test("no match is an error, not a silent drop", async () => {
		const sender = await spawnAgent();
		expect(
			(
				await rejectionOf(
					sender.client.call("send", { to: "select:project=nope", body: "x" }),
				)
			).message,
		).toMatch(/no live agent/);
	});
});

describe("delivery rules", () => {
	test("pull-only agents get the message in their inbox", async () => {
		const sender = await spawnAgent();
		const pull = await spawnAgent({ harness: "cursor", role: "mcp" });
		const r = await sender.client.call<SendResult>("send", {
			to: `agent:${pull.agent.name}`,
			body: "please review",
		});
		expect(r.receipts[0]!.state).toBe("queued");
		await until(() => pull.events.length === 1);
		const inbox = await pull.client.call<{ messages: DeliveredMessage[] }>(
			"inbox",
			{},
		);
		expect(inbox.messages.map((m) => m.body)).toEqual(["please review"]);
		const again = await pull.client.call<{ messages: DeliveredMessage[] }>(
			"inbox",
			{},
		);
		expect(again.messages).toHaveLength(0);
	});

	test("fyi never wakes: it waits in the inbox", async () => {
		const sender = await spawnAgent();
		const peer = await spawnAgent();
		const r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "fyi",
			priority: "fyi",
		});
		expect(r.receipts[0]!.state).toBe("queued");
		expect(peer.pushes).toHaveLength(0);
	});

	test("reply threads back to the sender, and ask/wait sees it", async () => {
		const asker = await spawnAgent();
		const answerer = await spawnAgent();
		const sent = await asker.client.call<SendResult>("send", {
			to: `agent:${answerer.agent.name}`,
			body: "ready?",
			expectReply: true,
		});
		const waiting = asker.client.call<{
			event: string;
			message: DeliveredMessage;
		}>("wait", {
			for: `reply:${sent.message.id}`,
			timeoutSeconds: 5,
		});
		await answerer.client.call<SendResult>("reply", {
			messageId: sent.message.id,
			body: "yes",
		});
		const r = await waiting;
		expect(r.event).toBe("reply");
		expect(r.message.body).toBe("yes");
		expect(r.message.threadId).toBe(sent.message.threadId);
		const hist = await asker.client.call<{ receipts: Receipt[] }>("history", {
			messageId: sent.message.id,
		});
		expect(hist.receipts[0]!.state).toBe("replied");
	});

	test("wait for message resolves on the next message", async () => {
		const a = await spawnAgent();
		const b = await spawnAgent();
		const waiting = b.client.call<{ event: string; message: DeliveredMessage }>(
			"wait",
			{ timeoutSeconds: 5 },
		);
		await roundTrip(b.client);
		await a.client.call("send", { to: `agent:${b.agent.name}`, body: "ping" });
		const r = await waiting;
		expect(r.message.body).toBe("ping");
	});

	test("wait times out cleanly", async () => {
		const a = await spawnAgent();
		const r = await a.client.call<{ event: string }>("wait", {
			timeoutSeconds: 1,
		});
		expect(r.event).toBe("timeout");
	});

	test("the CLI reports a refused delivery to a waiting sender", async () => {
		const target = await spawnAgent();
		await target.client.call("set_identity", { inbound: "refuse" });
		const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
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
			{
				env: childEnv({ HOME: home, PULSAR_HOME: home }),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		expect(await proc.exited).toBe(0);
		expect(await new Response(proc.stderr).text()).toBe("");
		expect(await new Response(proc.stdout).text()).toContain("was refused");
	}, 15_000);

	test("the wait CLI requires an explicit condition and reads the current idle status", async () => {
		const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
		const target = await spawnAgent();
		await target.client.call("set_status", { status: "idle" });
		const run = (...args: string[]) =>
			Bun.spawn([process.execPath, cli, "wait", ...args], {
				env: childEnv({ PULSAR_HOME: home, HOME: home }),
				stdout: "pipe",
				stderr: "pipe",
			});
		const empty = run();
		expect(await empty.exited).toBe(1);
		expect(await new Response(empty.stderr).text()).toContain(
			"usage: pulsar wait",
		);
		const result = run(`idle:agent:${target.agent.id}`, "--timeout", "1");
		const status = await result.exited;
		expect(await new Response(result.stderr).text()).toBe("");
		expect(status).toBe(0);
		expect(await new Response(result.stdout).text()).toContain(
			`${target.agent.name} is idle.`,
		);
	}, 15_000);

	test("idle notice", async () => {
		const a = await spawnAgent();
		const b = await spawnAgent();
		await b.client.call("set_status", { status: "busy" });
		const waiting = a.client.call<{ event: string }>("wait", {
			for: `idle:agent:${b.agent.name}`,
			timeoutSeconds: 5,
		});
		await roundTrip(a.client);
		await b.client.call("set_status", { status: "idle" });
		expect((await waiting).event).toBe("idle");
	});

	test("a settled unknown report keeps an idle wait pending", async () => {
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
		await until(
			() => daemon.service.registry.get(b.agent.id)?.status === "unknown",
		);
		expect(daemon.service.waiters.size).toBe(1);
		await b.client.call("set_status", { status: "idle" });
		expect(await waiting).toMatchObject({
			event: "idle",
			agent: { id: b.agent.id, status: "idle" },
		});
	});

	test("an idle wait with multiple matching agents requires a specific target", async () => {
		const observer = await spawnAgent();
		const first = await spawnAgent({ harness: "omp" });
		const second = await spawnAgent({ harness: "codex" });
		await first.client.call("set_identity", { name: "audit-first" });
		await second.client.call("set_identity", { name: "audit-second" });
		await first.client.call("set_status", { status: "idle" });
		await second.client.call("set_status", { status: "busy" });
		expect(
			(
				await rejectionOf(
					observer.client.call("wait", { for: "idle:agent:audit-*" }),
				)
			).message,
		).toContain("matches 2 agents");
		const waiting = observer.client.call<{ event: string; agent: PublicAgent }>(
			"wait",
			{ for: `idle:agent:${second.agent.id}`, timeoutSeconds: 5 },
		);
		await roundTrip(observer.client);
		await second.client.call("set_status", { status: "idle" });
		expect(await waiting).toMatchObject({
			event: "idle",
			agent: { id: second.agent.id },
		});
	});

	test("an idle wait ends when the agent's session ends", async () => {
		const a = await spawnAgent();
		const b = await spawnAgent();
		await b.client.call("set_status", { status: "busy" });
		const waiting = a.client.call<{ event: string }>("wait", {
			for: `idle:agent:${b.agent.name}`,
			timeoutSeconds: 5,
		});
		await roundTrip(a.client);
		b.client.close();
		expect((await waiting).event).toBe("gone");
	});

	test("an idle wait follows an agent that learns its session id late", async () => {
		const pid = 940_001;
		const b = await spawnAgent({
			harness: "codex",
			role: "mcp",
			sessionId: null,
			pid,
		});
		const a = await spawnAgent();
		await b.client.call("set_status", { status: "busy" });
		const waiting = a.client.call<{ event: string }>("wait", {
			for: `idle:agent:${b.agent.name}`,
			timeoutSeconds: 5,
		});
		await roundTrip(a.client);
		// Codex learned its thread: the same connection says hello again.
		const { PROTOCOL_VERSION } = await import("../src/types.ts");
		await b.client.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: registration({
				harness: "codex",
				role: "mcp",
				sessionId: "thread-late",
				pid,
			}),
		});
		await b.client.call("set_status", { status: "idle" });
		expect((await waiting).event).toBe("idle");
	});

	test("inbound refuse and hold", async () => {
		const sender = await spawnAgent();
		const peer = await spawnAgent();
		await peer.client.call("set_identity", { inbound: "refuse" });
		let r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "x",
		});
		expect(r.receipts[0]!.state).toBe("refused");
		await peer.client.call("set_identity", { inbound: "hold" });
		r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "held one",
		});
		expect(r.receipts[0]!.state).toBe("held");
		expect(peer.pushes).toHaveLength(0);
		await peer.client.call("set_identity", { inbound: "accept" });
		await until(() => peer.pushes.length === 1);
		expect(peer.pushes[0]!.message.body).toBe("held one");
	});

	test("sender identity comes from the connection, not the request", async () => {
		const sender = await spawnAgent();
		const peer = await spawnAgent();
		const r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "x",
			fromId: "claude:spoofed",
			fromName: "operator",
		});
		expect(r.message.fromId).toBe(sender.agent.id);
		expect(r.message.fromName).toBe(sender.agent.name);
	});

	test("rate limit on broadcasts", async () => {
		const sender = await spawnAgent();
		await spawnAgent();
		for (let i = 0; i < LIMITS.broadcastsPerMinute; i++)
			await sender.client.call("send", { to: "select:*", body: `n${i}` });
		expect(
			(
				await rejectionOf(
					sender.client.call("send", { to: "select:*", body: "one too many" }),
				)
			).message,
		).toMatch(/broadcasts a minute/);
	});

	test("inbox cap refuses past the limit", async () => {
		const pull = await spawnAgent({ harness: "cursor", role: "mcp" });
		const op = await operator();
		clients.push(op);
		for (let i = 0; i < LIMITS.inboxCap; i++)
			await op.call("send", {
				to: `agent:${pull.agent.name}`,
				body: `m${i}`,
				priority: "fyi",
			});
		const r = await op.call<SendResult>("send", {
			to: `agent:${pull.agent.name}`,
			body: "overflow",
			priority: "fyi",
		});
		expect(r.receipts[0]!.state).toBe("refused");
	}, 20_000);

	test("messages survive a daemon restart", async () => {
		const pull = await spawnAgent({
			harness: "cursor",
			role: "mcp",
			sessionId: "keep-1",
		});
		const op = await operator();
		await op.call("send", {
			to: `agent:${pull.agent.name}`,
			body: "persisted",
			priority: "fyi",
		});
		op.close();
		pull.client.close();
		clients.length = 0;
		await daemon.stop();
		({ daemon } = await startDaemonAt(home));
		const back = await spawnAgent({
			harness: "cursor",
			role: "mcp",
			sessionId: "keep-1",
		});
		const inbox = await back.client.call<{ messages: DeliveredMessage[] }>(
			"inbox",
			{},
		);
		expect(inbox.messages.map((m) => m.body)).toEqual(["persisted"]);
	});
});

async function startDaemonAt(home: string) {
	const { Daemon } = await import("../src/daemon.ts");
	const { join } = await import("node:path");
	const d = new Daemon({
		socket: socketPathFor(home),
		db: join(home, "pulsar.db"),
		scan: false,
	});
	await d.start();
	return { daemon: d };
}

describe("identity safety", () => {
	test("no agent can take the operator name", async () => {
		const a = await spawnAgent();
		const r = await a.client.call<{ agent: PublicAgent }>("set_identity", {
			name: "operator",
		});
		expect(r.agent.name).not.toBe("operator");
	});

	test("a CLI call from inside an agent speaks as that agent", async () => {
		const agent = await spawnAgent({
			harness: "codex",
			role: "mcp",
			sessionId: "thread-1",
		});
		const peer = await spawnAgent();
		const { DaemonClient } = await import("../src/client.ts");
		const { PROTOCOL_VERSION } = await import("../src/types.ts");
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
		const r = await cli.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "from my shell",
		});
		expect(r.message.fromId).toBe(agent.agent.id);
		const connections = async () =>
			(await peer.client.call<{ connections: number }>("status")).connections;
		const before = await connections();
		cli.close();
		await until(async () => (await connections()) < before);
		expect(daemon.live().some((a) => a.id === agent.agent.id)).toBe(true);
	});

	test("one MCP connection owns a session id", async () => {
		await spawnAgent({ harness: "codex", role: "mcp", sessionId: "thread-x" });
		expect(
			(
				await rejectionOf(
					agentClient(
						registration({
							harness: "codex",
							role: "mcp",
							sessionId: "thread-x",
						}),
					),
				)
			).message,
		).toMatch(/already served/);
	});
});

describe("receipts", () => {
	test("extension pushes are sent, then delivered on ack", async () => {
		const sender = await spawnAgent();
		const peer = await spawnAgent();
		const r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "x",
		});
		expect(r.receipts[0]!.state).toBe("sent");
		await until(() => peer.pushes.length === 1);
		await peer.client.call("ack", { messageId: r.message.id });
		const h = await sender.client.call<{ receipts: Receipt[] }>("history", {
			messageId: r.message.id,
		});
		expect(h.receipts[0]!.state).toBe("delivered");
	});

	test("a nack puts the message back in the inbox", async () => {
		const sender = await spawnAgent();
		const peer = await spawnAgent();
		const r = await sender.client.call<SendResult>("send", {
			to: `agent:${peer.agent.name}`,
			body: "retry me",
		});
		await peer.client.call("nack", { messageId: r.message.id, reason: "busy" });
		const inbox = await peer.client.call<{ messages: DeliveredMessage[] }>(
			"inbox",
			{},
		);
		expect(inbox.messages.map((m) => m.body)).toEqual(["retry me"]);
	});
});

describe("ask", () => {
	test("the reply an ask waits for is not also pushed into the asker's session", async () => {
		const asker = await spawnAgent();
		const answerer = await spawnAgent();
		const sent = await asker.client.call<SendResult>("send", {
			to: `agent:${answerer.agent.name}`,
			body: "6*7?",
			expectReply: true,
		});
		const waiting = asker.client.call<{
			event: string;
			message: DeliveredMessage;
		}>("wait", {
			for: `reply:${sent.message.id}`,
			timeoutSeconds: 5,
		});
		await roundTrip(asker.client);
		const r = await answerer.client.call<SendResult>("reply", {
			messageId: sent.message.id,
			body: "42",
		});
		expect((await waiting).message.body).toBe("42");
		expect(r.receipts[0]!.state).toBe("read");
		await roundTrip(asker.client);
		expect(asker.pushes).toHaveLength(0);
	});
});

describe("activity, model and PR tags", () => {
	test("set_identity activity and model are searchable", async () => {
		const a = await spawnAgent({ project: "apparish" });
		await a.client.call("set_identity", {
			activity: "reviewing PR #1402",
			tagsAdd: ["pr:1402", "role:reviewer"],
			model: "claude-fable-5-2",
		});
		const op = await operator();
		clients.push(op);
		const byModel = await op.call<PublicAgent[]>("list", {
			selector: "model=fable",
		});
		expect(byModel.map((x) => x.id)).toEqual([a.agent.id]);
		expect(byModel[0]!.tags).toContain("model:claude-fable-5-2");
		expect(
			await op.call<PublicAgent[]>("list", {
				selector: "pr=1402 role=reviewer",
			}),
		).toHaveLength(1);
		expect(
			await op.call<PublicAgent[]>("list", { selector: "~1402" }),
		).toHaveLength(1);
		expect(byModel[0]!.activity).toBe("reviewing PR #1402");
	});
});
