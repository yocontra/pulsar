import { describe, expect, test } from "bun:test";
import {
	agentsText,
	askText,
	messageText,
	receiptsText,
	terminalReplyText,
	waitText,
} from "../src/format.ts";
import type { AskResponse } from "../src/http/wire.ts";
import {
	describePulsar,
	parseAgents,
	parseIdentity,
	parseMessages,
	parseSend,
	parseWait,
	pulsarTool,
	receiptSummary,
	recipients,
	resultBody,
} from "../src/transcripts/pulsar.ts";
import type { DeliveredMessage, PublicAgent, Receipt } from "../src/types.ts";

const SEND_OUT =
	"Sent m_42 to 4 agents:\n- reviewer: delivered via push\n- builder: read\n- docs: queued\n- old: sent via cli (handed over)\n\n📨 2 unread Pulsar messages: call inbox to read.";

describe("pulsarTool, recipients & parsers", () => {
	test.each([
		["mcp__pulsar__send", "send"],
		["pulsar.inbox", "inbox"],
		["send", null],
		["mcp__pulsar__unknown_tool", null],
	] as const)("%s -> %s", (name, want) =>
		expect(pulsarTool(name)).toBe(want as never),
	);

	test("recipients, resultBody & parsers", () => {
		expect([
			recipients("*"),
			recipients("harness=codex status=idle")[0]!.label,
			recipients("reviewer"),
			resultBody(SEND_OUT),
			resultBody("2 agents (*):\n- a · [codex]\nYou are me (claude:1)."),
		]).toEqual([
			[{ label: "everyone", selector: "*" }],
			"every codex agent who is idle",
			[{ label: "reviewer", agent: "reviewer" }],
			expect.not.stringContaining("📨"),
			"2 agents (*):\n- a · [codex]",
		]);

		const r = parseSend(SEND_OUT);
		expect([
			r.messageId,
			r.receipts.map((x) => x.state),
			receiptSummary(r.receipts),
			parseSend("Reply from reviewer:\nLooks good.\n(message m_9)").reply,
			parseSend("No reply to m_1 within 120s. Delivery:\n- reviewer: delivered")
				.timedOut,
			parseSend("m_1 was declined: - reviewer: nacked (busy)").terminal,
		]).toEqual([
			"m_42",
			["delivered", "read", "queued", "sent"],
			["delivered to 2", "1 queued", "sent to 1"],
			{ from: "reviewer", body: "Looks good.", id: "m_9" },
			true,
			"declined",
		]);

		const m = parseMessages(
			"2 message(s):\n- m_1 · from reviewer [codex] · 3m ago · urgent · wants a reply\n  Check diff.\n- m_2 · from builder [claude] · 10s ago · reply to m_0\n  Done",
		);
		expect(m[0]).toMatchObject({
			id: "m_1",
			priority: "urgent",
			wantsReply: true,
		});
		expect(m[1]!.replyTo).toBe("m_0");

		const list = parseAgents(
			"14 agents (project=apparish):\n- reviewer · [codex] · idle · push · id=codex:019a\n  doing: Reviewing PR 12",
		);
		expect([list.total, list.agents[0]]).toEqual([
			14,
			expect.objectContaining({
				name: "reviewer",
				harness: "codex",
				status: "idle",
				activity: "Reviewing PR 12",
				id: "codex:019a",
			}),
		]);
		expect(
			parseIdentity(
				"You are builder (claude:1)\nharness: claude\nactivity: Fixing #12\ntags: role:author, pr:12\nunread: 0",
			),
		).toEqual({
			name: "builder",
			id: "claude:1",
			harness: "claude",
			activity: "Fixing #12",
			tags: ["role:author", "pr:12"],
			unread: 0,
		});
		expect([
			parseWait("Nothing happened within 300s.").timedOut,
			parseWait("reviewer is idle.").idle,
			parseWait("reply:\n- m_3 · from reviewer [codex] · 0s ago\n  Yes").message
				?.body,
		]).toEqual([true, "reviewer", "Yes"]);
	});

	test("describePulsar cards across tools & errors", () => {
		expect(
			describePulsar(
				"send",
				{ to: "project=apparish", body: "hi", await_reply: true },
				{ done: false },
			),
		).toMatchObject({
			verb: "Sending to",
			label: "Urgent",
			facts: ["waiting for reply"],
		});
		expect(
			describePulsar(
				"send",
				{ to: "reviewer", body: "x", priority: "fyi" },
				{ done: true, output: SEND_OUT },
			),
		).toMatchObject({
			label: "Don't wake",
			facts: ["delivered to 2", "1 queued", "sent to 1"],
		});
		expect(
			describePulsar(
				"respond",
				{ message_id: "m_1", state: "declined", text: "busy", retry: true },
				{ done: true, output: "m_1 will come back to you later." },
			),
		).toMatchObject({ verb: "Declined (retry later)", answers: "m_1" });
		expect(
			describePulsar(
				"wait",
				{ for: "idle:reviewer", timeout_seconds: 300 },
				{ done: true, output: "Nothing happened within 300s." },
			),
		).toMatchObject({ verb: "Waited for", facts: ["timed out after 5 min"] });
		expect(
			describePulsar(
				"send",
				{ to: "x", body: "y" },
				{ done: true, isError: true, output: 'pulsar: no agent matches "x"' },
			).error,
		).toBe("No agent matches \u201cx\u201d");
	});
});

test("a send card names every final outcome that send can print", () => {
	const outcome = (event: string, state: string, detail?: string) => {
		const receipt = {
				agentId: "codex:abc",
				agentName: "bob",
				state,
				detail,
			} as Receipt,
			text = terminalReplyText("m_1", { event, receipt }, [receipt])!,
			sent = parseSend(text);
		return [
			sent.messageId,
			sent.terminal,
			sent.receipts.map((r) => `${r.name} ${r.state}`),
			describePulsar(
				"send",
				{ to: "agent:bob", body: "Hi", await_reply: true },
				{ done: true, output: text },
			).facts,
		];
	};
	expect([
		outcome("refused", "refused", "no"),
		outcome("done", "done"),
		outcome("nacked", "nacked", "busy"),
		outcome("nacked", "nacked", "Delivery unknown: lost"),
		outcome("dead", "dead"),
		outcome("withdrawn", "withdrawn"),
		outcome("unknown", "unknown"),
	]).toEqual([
		["m_1", "refused", ["bob refused"], ["refused"]],
		["m_1", "done without a reply", ["bob done"], ["done without a reply"]],
		["m_1", "declined", ["bob nacked"], ["declined"]],
		["m_1", "unconfirmed", ["bob unconfirmed"], ["unconfirmed"]],
		["m_1", "given up", ["bob dead"], ["given up"]],
		["m_1", "withdrawn", ["bob withdrawn"], ["withdrawn"]],
		["m_1", "unconfirmed", ["bob unconfirmed"], ["unconfirmed"]],
	]);
});

const peer = (over: Partial<PublicAgent> = {}) =>
	({
		id: "codex:abc",
		name: "bob",
		harness: "codex",
		project: "p",
		tags: [],
		status: "idle",
		activity: "Reviewing",
		inbound: "accept",
		registered: true,
		reach: "push",
		lastSeen: Date.now(),
		...over,
	}) as PublicAgent;

test("the agent list card reads the rows that list_agents prints", () => {
	const listed = parseAgents(
		agentsText(
			[
				peer({ lastSeen: Date.now() - 300_000 }),
				peer(),
				peer({ status: "gone" }),
				peer({ id: "muse-code:1", harness: "muse-code", status: "busy" }),
			],
			"select:*",
		),
	);
	expect(listed.agents.map((a) => [a.name, a.id, a.harness, a.status])).toEqual(
		[
			["bob", "codex:abc", "codex", "idle"],
			["bob", "codex:abc", "codex", "idle"],
			["bob", "codex:abc", "codex", "gone"],
			["bob", "muse-code:1", "muse-code", "busy"],
		],
	);

	const match = (over: object) => ({
			agent: { ...peer(), state: "idle", ...over },
			score: 1,
			evidence: ["Edited a.ts"],
		}),
		found = parseAgents(
			askText({
				question: "who",
				matches: [
					match({ machine: "mac" }),
					match({ machine: null, project: null }),
					match({ machine: "Sam's Mac", state: "needs-you" }),
					match({ id: "muse-code:1" }),
				],
				total: 6,
				scanned: 9,
			} as unknown as AskResponse),
		);
	expect([
		found.total,
		found.agents.map((a) => [a.name, a.id, a.harness, a.status]),
	]).toEqual([
		6,
		[
			["bob", "codex:abc", "codex", "idle"],
			["bob", "codex:abc", "codex", "idle"],
			["bob", "codex:abc", "codex", "needs-you"],
			["bob", "muse-code:1", "muse-code", "idle"],
		],
	]);
});

test("reply, wait and identity cards show agent names without the address prefix", () => {
	const message = {
			id: "m_2",
			from: { id: "codex:abc", name: "bob", harness: "codex", project: "p" },
			fromId: "codex:abc",
			fromName: "bob",
			body: "Yes",
			priority: "normal",
			createdAt: Date.now(),
		} as DeliveredMessage,
		receipt = {
			agentId: "codex:abc",
			agentName: "bob",
			state: "delivered",
		} as Receipt;
	expect([
		parseSend("Reply from agent:bob:\nYes\n(message m_2)").reply,
		parseWait(waitText({ event: "idle", agent: peer() }, 60)).idle,
		parseWait(waitText({ event: "reply", message }, 60)).message?.from,
		parseMessages(messageText(message))[0]?.from,
		parseSend(`Sent m_1 to 1 agent:\n${receiptsText([receipt])}`).receipts,
		parseIdentity("You are agent:bob (agent:codex:abc)\nunread: 0"),
	]).toEqual([
		{ from: "bob", body: "Yes", id: "m_2" },
		"bob",
		{ name: "bob", harness: "codex" },
		{ name: "bob", harness: "codex" },
		[{ name: "bob", state: "delivered" }],
		{ name: "bob", id: "codex:abc", tags: [], unread: 0 },
	]);
});
