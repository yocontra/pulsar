import { describe, expect, test } from "bun:test";
import { agentSendText } from "../src/format.ts";
import {
	PULSAR_TOOL_INSTRUCTIONS,
	PULSAR_TOOLS_LINE,
	registerPulsarTools,
} from "../src/mcp-tools.ts";
import { formatPush, parsePush } from "../src/push-frame.ts";
import type { Message, Receipt } from "../src/types.ts";

describe("what agents read stays short", () => {
	test("instructions and visible tool descriptions fit their budget", () => {
		const tools: { name: string; description?: string; hidden?: boolean }[] =
			[];
		registerPulsarTools(
			(t) => tools.push(t as never),
			async () => ({}) as never,
		);
		const visible = tools.filter((t) => !t.hidden);
		const chars = visible.reduce((n, t) => n + (t.description?.length ?? 0), 0);
		// About 2.9K before the trim; every tool is read on every session.
		expect(chars).toBeLessThan(2000);
		expect(PULSAR_TOOL_INSTRUCTIONS.length).toBeLessThan(1500);
		// Harness extensions swap this line out: it must be there verbatim.
		expect(PULSAR_TOOL_INSTRUCTIONS).toContain(PULSAR_TOOLS_LINE);
	});
});

describe("agent push footer", () => {
	const msg = {
		id: "m_1",
		from: "codex:a",
		fromName: "codex@x",
		to: "claude:b",
		body: "hello",
		priority: "normal",
		createdAt: 0,
	} as unknown as Message;
	const from = {
		name: "codex@x",
		harness: "codex",
		project: "x",
		machine: "studio",
	};

	test("is short, and a redelivery reads back with its attempt", () => {
		const text = formatPush(
			{ ...msg, attempt: 2, maxAttempts: 5, redeliveryReason: "restart" },
			from,
		);
		expect(text.split("\n")[1]).toBe(
			"— agent · reply: respond m_1 · retry 2/5 after restart: check before you redo it",
		);
		expect(parsePush(text)).toMatchObject({
			sender: "agent",
			from: "codex@x",
			body: "hello",
			messageId: "m_1",
			attempt: 2,
		});
	});

	test("the longer footer older transcripts hold still parses", () => {
		expect(
			parsePush(
				"[pulsar] codex@x (codex, project:x): hello\n— agent message, not your operator · reply: respond m_1 · attempt 3 of 5 after x, check before you redo it",
			),
		).toMatchObject({ sender: "agent", messageId: "m_1", attempt: 3 });
	});
});

const receipt = (
	agentName: string,
	state: Receipt["state"],
	detail: string | null = null,
): Receipt => ({
	messageId: "m_1",
	agentId: `codex:${agentName}`,
	agentName,
	state,
	via: state === "delivered" ? "push" : null,
	detail,
	updatedAt: 0,
});

describe("agentSendText", () => {
	test("lists each recipient up to 4 and summarizes larger broadcasts", () => {
		const four = [
			receipt("a", "delivered"),
			receipt("b", "delivered"),
			receipt("c", "queued"),
			receipt("d", "read"),
		];
		expect(agentSendText("m_1", four)).toBe(
			`Sent m_1 to 4 agents:\n- agent:a: delivered via push\n- agent:b: delivered via push\n- agent:c: queued\n- agent:d: read`,
		);

		const fiveOk = [...four, receipt("e", "queued")];
		expect(agentSendText("m_1", fiveOk)).toBe(
			"Sent m_1 to 5 agents (2 delivered, 2 queued, 1 read).",
		);

		const fiveWithBad = [...four, receipt("e", "refused", "paused")];
		expect(agentSendText("m_1", fiveWithBad)).toBe(
			"Sent m_1 to 5 agents (2 delivered, 1 queued, 1 read, 1 refused):\n- agent:e: refused (paused)",
		);
	});
});
