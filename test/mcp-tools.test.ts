/**
 * The consolidated MCP tools (list_agents, send, respond, wait, inbox,
 * set_identity): `respond` drives the same delivery states as the 1.x
 * ack/done/nack/reply tools, `send await_reply` is `ask`, and the 1.x names
 * still work as hidden aliases.
 */
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DaemonClient } from "../src/client.ts";
import type { Daemon } from "../src/daemon.ts";
import type { DeliveredMessage, Message, Receipt } from "../src/types.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { agentClient, registration, startDaemon, until } from "./helpers.ts";
import { runtimeBinary } from "./mem-harness.ts";

/** A folder that exists on every platform (no /tmp on Windows). */
const TMP = tmpdir();

/** The real node (a version-manager shim needs the real HOME). */
const NODE = runtimeBinary("node");

setDefaultTimeout(30_000);

const cli = join(import.meta.dir, "..", "src", "cli.ts");
let daemon: Daemon;
let home: string;
let cleanup: () => void;
const clients: Client[] = [];
const peers: DaemonClient[] = [];

beforeAll(async () => {
	({ daemon, home, cleanup } = await startDaemon());
});

afterAll(async () => {
	for (const c of clients) await c.close();
	for (const p of peers) p.close();
	await daemon.stop();
	cleanup();
});

async function mcp(sessionId: string, harness = "codex") {
	const transport = new StdioClientTransport({
		command: NODE,
		args: [cli, "mcp"],
		cwd: TMP,
		env: {
			...(process.env as Record<string, string>),
			HOME: home,
			PULSAR_HOME: home,
			PULSAR_HARNESS: harness,
			PULSAR_SESSION_ID: sessionId,
			PULSAR_NO_SCAN: "1",
		},
		stderr: "ignore",
	});
	const client = new Client({ name: "tools-test", version: "0" });
	await client.connect(transport);
	clients.push(client);
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const r = (await client.callTool({ name, arguments: args })) as {
			content: { text: string }[];
			isError?: boolean;
		};
		return { text: r.content.map((c) => c.text).join("\n"), err: !!r.isError };
	};
	const me = await call("set_identity");
	const id = /\(([^)]+)\)/.exec(me.text)![1]!;
	return { client, call, id, rawId: id.replace(/^agent:/, "") };
}

/** A fake agent that asks the MCP agent things and reads the receipts. */
async function asker() {
	const a = await agentClient(
		registration({ sessionId: `asker-${peers.length}` }),
	);
	peers.push(a.client);
	const ask = async (to: string, body: string) =>
		(
			await a.client.call<{ message: Message }>("send", {
				to,
				body,
				expectReply: true,
			})
		).message.id;
	const receipt = async (id: string) =>
		(
			await a.client.call<{ receipts: Receipt[] }>("history", {
				messageId: id,
			})
		).receipts[0]!;
	return { ...a, ask, receipt };
}

describe("tool list", () => {
	test("ten tools listed; legacy aliases removed", async () => {
		const { client, call } = await mcp("tools-list");
		const listed = (await client.listTools()).tools.map((t) => t.name);
		expect(listed).toEqual([
			"list_agents",
			"inspect_agent",
			"send",
			"respond",
			"inbox",
			"wait",
			"set_identity",
			"manage_agent",
			"lane",
			"schedule",
		]);
		const respond = (await client.listTools()).tools.find(
			(t) => t.name === "respond",
		)!;
		expect(respond.inputSchema.required).toEqual(["message_id", "state"]);
		expect(
			(respond.inputSchema.properties as Record<string, { enum?: string[] }>)
				.state?.enum,
		).toEqual(["working", "reply", "done", "declined"]);
		for (const [name, args] of [
			["whoami", {}],
			["who", { question: "who is on nothing" }],
			["history", { query: "zzz" }],
			["ack", { message_id: "m_nope" }],
			["done", { message_id: "m_nope" }],
			["nack", { message_id: "m_nope", reason: "x" }],
			["reply", { message_id: "m_nope", body: "x" }],
			["ask", { to: "agent:nobody-here", body: "q", timeout_seconds: 5 }],
		] as const) {
			const r = await call(name, args);
			expect(r.err).toBe(true);
			expect(r.text).toContain(`Tool ${name} not found`);
		}
	});
});

describe("inspect_agent", () => {
	test("the tool and `pulsar inspect` give the same answer, and agents find the tool", async () => {
		const { client, call } = await mcp("inspector");
		const target = await asker();
		const me = `agent:${target.agent.id}`;
		expect(client.getInstructions()).toContain("inspect_agent");
		// Each agent's id is in its line, ready for inspect_agent.
		const list = await call("list_agents");
		expect(list.text).toContain(` · id=${me}`);
		const tool = await call("inspect_agent", { target: me });
		expect(tool.err).toBe(false);
		expect(tool.text).toContain(`inspect_agent ${me} with view=turns`);
		// Async: this test process also runs the daemon the CLI talks to.
		const run = await promisify(execFile)(NODE, [cli, "inspect", me], {
			encoding: "utf8",
			env: {
				...(process.env as Record<string, string>),
				HOME: home,
				PULSAR_HOME: home,
				PULSAR_NO_SCAN: "1",
			},
		});
		expect(run.stdout).toContain(`pulsar inspect "${me}" --view turns`);
		expect(run.stdout.split("\nMore:")[0]!.trim()).toBe(
			tool.text.split("\nMore:")[0]!.trim(),
		);
		// `pulsar handoff` prints the same instructions as view=instructions,
		// and --to <agent> sends them.
		const env = {
			...(process.env as Record<string, string>),
			HOME: home,
			PULSAR_HOME: home,
			PULSAR_NO_SCAN: "1",
		};
		const instructions = await call("inspect_agent", {
			target: me,
			view: "instructions",
			note: "report your plan only",
		});
		const handoff = await promisify(execFile)(
			NODE,
			[cli, "handoff", me, "--note", "report your plan only"],
			{ encoding: "utf8", env },
		);
		expect(handoff.stdout.trim()).toBe(instructions.text.trim());
		expect(handoff.stdout).toContain(`inspect_agent with target "${me}"`);
		expect(handoff.stdout).not.toContain("pulsar inspect");
		expect(handoff.stdout).toContain("Note: report your plan only");
		const cliNote = await promisify(execFile)(
			NODE,
			[cli, "inspect", me, "--view", "instructions", "--note", "cli note"],
			{ encoding: "utf8", env },
		);
		expect(cliNote.stdout).toContain("Note: cli note");
		const sent = await promisify(execFile)(
			NODE,
			[cli, "handoff", me, "--to", me],
			{ encoding: "utf8", env },
		);
		expect(sent.stdout).toContain("Sent the handoff");
		const missing = await call("inspect_agent", {
			target: "agent:nobody-here",
		});
		expect(missing.err).toBe(true);
		expect(missing.text).toContain("no agent nobody-here");
	});
});

describe("command-style harnesses (omp)", () => {
	test("main arguments are listed as required positionals, in order", async () => {
		const { client, call } = await mcp("omp-tools", "omp");
		const tools = (await client.listTools()).tools;
		const required = (name: string) =>
			tools.find((t) => t.name === name)?.inputSchema.required;
		expect(required("list_agents")).toEqual(["selector"]);
		expect(required("send")).toEqual(["to", "body"]);
		expect(required("respond")).toEqual(["message_id", "state", "text"]);
		// Bare inbox stays valid (omp refuses a missing required argument).
		expect(required("inbox")).toBeUndefined();
		const r = await call("list_agents", { selector: "agent:iphone-13-mini" });
		expect(r.err).toBe(false);
		expect(r.text).toContain('No live agents match "agent:iphone-13-mini"');
		const bare = await call("list_agents", { selector: "iphone-13-mini" });
		expect(bare.err).toBe(true);
		// Calls without the listed-as-required arguments still work.
		expect((await call("list_agents")).err).toBe(false);
	});

	test("other harnesses keep optional arguments optional", async () => {
		const { client } = await mcp("codex-tools");
		const tools = (await client.listTools()).tools;
		expect(
			tools.find((t) => t.name === "list_agents")?.inputSchema.required,
		).toBeUndefined();
	});
});

describe("respond", () => {
	test("working → acked, reply → replied (and the asker gets the answer)", async () => {
		const b = await mcp("resp-a");
		const a = await asker();
		const id = await a.ask(b.id, "can you check the build?");
		const w = await b.call("respond", { message_id: id, state: "working" });
		expect(w.text).toContain(`Working on ${id}`);
		expect((await a.receipt(id)).state).toBe("acked");
		const r = await b.call("respond", {
			message_id: id,
			state: "reply",
			text: "build is green",
		});
		expect(r.text).toMatch(/Replied with m_/);
		expect((await a.receipt(id)).state).toBe("replied");
		await until(() => a.events.some((m) => m.body === "build is green"));
	});

	test("done with text → done, and the text reaches the sender as the reply", async () => {
		const b = await mcp("resp-b");
		const a = await asker();
		const id = await a.ask(b.id, "rebase please");
		await b.call("respond", { message_id: id, state: "working" });
		const d = await b.call("respond", {
			message_id: id,
			state: "done",
			text: "rebased on main",
		});
		expect(d.text).toContain(`Marked ${id} done and sent the result`);
		expect((await a.receipt(id)).state).toBe("done");
		await until(() => a.events.some((m) => m.body === "rebased on main"));
	});

	test("done without text → done, nothing sent", async () => {
		const b = await mcp("resp-c");
		const a = await asker();
		const id = await a.ask(b.id, "tidy up");
		const d = await b.call("respond", { message_id: id, state: "done" });
		expect(d.text).toBe(`Marked ${id} done.`);
		expect((await a.receipt(id)).state).toBe("done");
	});

	test("declined → nacked with the reason; retry → queued again", async () => {
		const b = await mcp("resp-d");
		const a = await asker();
		const id = await a.ask(b.id, "deploy prod");
		const n = await b.call("respond", {
			message_id: id,
			state: "declined",
			text: "no prod access",
		});
		expect(n.text).toContain(`Declined ${id} (nacked)`);
		const r = await a.receipt(id);
		expect(r.state).toBe("nacked");
		expect(r.result).toBe("no prod access");

		const id2 = await a.ask(b.id, "try later");
		const n2 = await b.call("respond", {
			message_id: id2,
			state: "declined",
			text: "busy",
			retry: true,
		});
		expect(n2.text).toContain("will come back to you later");
		expect((await a.receipt(id2)).state).toBe("queued");
	});

	test("reply and declined need text; bad states are refused", async () => {
		const b = await mcp("resp-e");
		const a = await asker();
		const id = await a.ask(b.id, "q");
		const r1 = await b.call("respond", { message_id: id, state: "reply" });
		expect(r1).toEqual({
			err: true,
			text: "pulsar: reply needs text: the answer",
		});
		const r2 = await b.call("respond", {
			message_id: id,
			state: "declined",
			text: "  ",
		});
		expect(r2.err).toBe(true);
		const r3 = await b.call("respond", { message_id: id, state: "maybe" });
		expect(r3.err).toBe(true);
		expect(r3.text).toContain("Invalid option");
		// Nothing changed the receipt.
		expect((await a.receipt(id)).state).not.toBe("replied");
	});

	test("respond state updates receipts; legacy ack/done/nack removed", async () => {
		const b = await mcp("resp-f");
		const a = await asker();
		const id = await a.ask(b.id, "x");
		await b.call("respond", { message_id: id, state: "working" });
		expect((await a.receipt(id)).state).toBe("acked");
		await b.call("respond", { message_id: id, state: "done" });
		expect((await a.receipt(id)).state).toBe("done");
		const id2 = await a.ask(b.id, "y");
		await b.call("respond", {
			message_id: id2,
			state: "declined",
			text: "no",
		});
		expect((await a.receipt(id2)).state).toBe("nacked");
	});

	test("done with text when the sender is offline queues in its inbox with an offline hint", async () => {
		const b = await mcp("resp-off-done");
		const a = await asker();
		const sessionId = a.agent.sessionId!;
		const id = await a.ask(b.id, "deploy site");
		a.client.close();
		await until(
			() => daemon.service.registry.get(a.agent.id)?.status === "gone",
		);
		const d = await b.call("respond", {
			message_id: id,
			state: "done",
			text: "Included in commit 79c2c120",
		});
		expect(d.err).toBe(false);
		expect(d.text).toContain("queued the result in");
		expect(d.text).toContain("is currently offline");
		expect(d.text).toContain("won't be read until it comes back online");
		expect(daemon.service.store.receipt(id, b.rawId)?.state).toBe("done");
		const a2 = new DaemonClient();
		await a2.connect(false);
		peers.push(a2);
		const pushes: Array<{ message: DeliveredMessage; text: string }> = [];
		a2.on("push", (p) =>
			pushes.push(p as { message: DeliveredMessage; text: string }),
		);
		await a2.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: registration({ sessionId }),
		});
		await until(() =>
			pushes.some((p) => p.message.body === "Included in commit 79c2c120"),
		);
	});

	test("reply when the sender is offline queues in its inbox with an offline hint", async () => {
		const b = await mcp("resp-off-reply");
		const a = await asker();
		const sessionId = a.agent.sessionId!;
		const id = await a.ask(b.id, "status?");
		a.client.close();
		await until(
			() => daemon.service.registry.get(a.agent.id)?.status === "gone",
		);
		const r = await b.call("respond", {
			message_id: id,
			state: "reply",
			text: "live page verified",
		});
		expect(r.err).toBe(false);
		expect(r.text).toMatch(/Replied with m_/);
		expect(r.text).toContain("queued");
		expect(r.text).toContain("is currently offline");
		const a2 = new DaemonClient();
		await a2.connect(false);
		peers.push(a2);
		const pushes: Array<{ message: DeliveredMessage; text: string }> = [];
		a2.on("push", (p) =>
			pushes.push(p as { message: DeliveredMessage; text: string }),
		);
		await a2.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: registration({ sessionId }),
		});
		await until(() =>
			pushes.some((p) => p.message.body === "live page verified"),
		);
	});
});

describe("send await_reply, list_agents question, inbox history, set_identity", () => {
	test("send await_reply=true blocks for the reply (ask)", async () => {
		const b = await agentClient(registration({ sessionId: "await-b" }));
		peers.push(b.client);
		const a = await mcp("await-a");
		const pending = a.call("send", {
			to: `agent:${b.agent.id}`,
			body: "what branch are you on?",
			await_reply: true,
			timeout_seconds: 20,
		});
		await until(() => b.pushes.length > 0, 10_000);
		await b.client.call("reply", {
			messageId: b.pushes[0]!.message.id,
			body: "main",
		});
		const got = await pending;
		expect(got.text).toContain("Reply from");
		expect(got.text).toContain("main");
	});

	test("a silent completion and a refused send report the final receipt", async () => {
		const recipient = await agentClient(
			registration({ sessionId: "finish-worker" }),
		);
		peers.push(recipient.client);
		const sender = await mcp("finish-sender");
		const request = {
			to: `agent:${recipient.agent.id}`,
			body: "check the build",
			await_reply: true,
			timeout_seconds: 5,
		};
		const pending = sender.call("send", request);
		await until(() => recipient.pushes.length === 1);
		const id = recipient.pushes[0]!.message.id;
		await recipient.client.call("msg.done", { messageId: id });
		expect((await pending).text).toContain(
			`${id} was marked done without a reply`,
		);
		expect(
			(await sender.call("wait", { for: `reply:${id}`, timeout_seconds: 1 }))
				.text,
		).toContain("done:");
		await recipient.client.call("set_identity", { inbound: "refuse" });
		expect((await sender.call("send", request)).text).toContain("was refused");
	});

	test("a lost confirmation ends a waiting send without reporting a decline", async () => {
		const b = await agentClient(registration({ sessionId: "unconfirmed-b" }));
		peers.push(b.client);
		const a = await mcp("unconfirmed-a");
		const pending = a.call("send", {
			to: `agent:${b.agent.id}`,
			body: "test",
			await_reply: true,
			timeout_seconds: 20,
		});
		await until(() => b.pushes.length > 0, 10_000);
		const id = b.pushes[0]!.message.id;
		const receipt: Receipt = {
			...daemon.store.receipt(id, b.agent.id)!,
			state: "unknown",
			detail: "Delivery unknown: the terminal closed before confirming.",
		};
		daemon.store.setReceipt(receipt);
		daemon.service.deliveries.settle(id, receipt);
		expect((await pending).text).toContain(`${id} has unconfirmed delivery:`);
		const repeated = await a.call("wait", {
			for: `reply:${id}`,
			timeout_seconds: 1,
		});
		expect(repeated.text).toContain("unconfirmed:");
		expect(b.pushes).toHaveLength(1);
	});

	test("send await_reply times out with the delivery", async () => {
		const silent = await agentClient(registration({ sessionId: "silent" }));
		peers.push(silent.client);
		const a = await mcp("await-t");
		const r = await a.call("send", {
			to: `agent:${silent.agent.id}`,
			body: "?",
			await_reply: true,
			timeout_seconds: 5,
		});
		expect(r.text).toMatch(/^No reply to m_\S+ within 5s\. Delivery:/);
		expect(silent.pushes).toHaveLength(1);
		expect(silent.pushes[0]!.message.priority).toBe("urgent");
		expect(silent.pushes[0]!.message.expectReply).toBe(true);
	});

	test("list_agents question looks up; inbox query searches history", async () => {
		const a = await mcp("q-a");
		const q = await a.call("list_agents", {
			question: "who is editing src/nowhere.ts",
		});
		expect(q.text).toContain("Nobody matches");
		const peer = await asker();
		await peer.client.call("send", {
			to: a.id,
			body: "needle7781 in a haystack",
		});
		const h = await a.call("inbox", { query: "needle7781" });
		expect(h.text).toContain("needle7781");
		const none = await a.call("inbox", { query: "zzz-not-there" });
		expect(none.text).toBe("No messages found.");
	});

	test("set_identity sets and returns the identity; inherit_from claims handoff; ghost anon hidden", async () => {
		const a = await mcp("ident");
		const r = await a.call("set_identity", {
			activity: "reviewing PR #9",
			tags_add: ["role:reviewer", "workstream:auth"],
		});
		expect(r.text).toContain("activity: reviewing PR #9");
		expect(r.text).toContain("role:reviewer");
		expect(r.text).toMatch(/unread: \d+/);
		const again = await a.call("set_identity");
		expect(again.text).toContain("activity: reviewing PR #9");

		const b = await mcp("claimer");
		const claimed = await b.call("set_identity", { inherit_from: a.id });
		expect(claimed.err).toBe(false);
		expect(claimed.text).toContain("activity: reviewing PR #9");
		expect(claimed.text).toContain("role:reviewer");
		expect(claimed.text).toContain("workstream:auth");
		const aAfter = await a.call("set_identity");
		expect(aAfter.text).toContain(`handed-off: to ${b.rawId}`);

		const ghost = await agentClient(
			registration({
				harness: "unknown",
				role: "mcp",
				capabilities: [],
				pid: null,
			}),
		);
		peers.push(ghost.client);
		const listed = await b.call("list_agents");
		expect(listed.text).not.toContain(ghost.agent.id);
	});
});
