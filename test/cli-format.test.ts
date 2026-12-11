import { describe, expect, test } from "bun:test";
import { agentsTable, sentText } from "../src/cli-format.ts";
import { OFFLINE_INBOX_DETAIL } from "../src/receipt-label.ts";
import { plainStyle as s } from "../src/style.ts";
import type { PublicAgent, Receipt } from "../src/types.ts";

const receipt = (agentName: string, state: string, extra = {}): Receipt =>
	({
		messageId: "m_1",
		agentId: `claude:${agentName}`,
		agentName,
		state,
		via: null,
		detail: null,
		updatedAt: 0,
		...extra,
	}) as Receipt;
const agent = (name: string, extra: Partial<PublicAgent> = {}) =>
	({
		id: `claude:${name}`,
		name,
		harness: "claude",
		status: "idle",
		project: "pulsar",
		branch: "main",
		tags: ["pr:12", "role:reviewer"],
		reach: "push",
		registered: true,
		inbound: "accept",
		...extra,
	}) as PublicAgent;

describe("cli-format", () => {
	test("sentText formats single, offline, multi-recipient, failure & verbose outputs", () => {
		expect(
			sentText(
				"Sent",
				"m_1",
				[receipt("api", "delivered", { via: "push" })],
				s,
			),
		).toBe("✓ Sent m_1 to agent:api · delivered via push");
		expect(
			sentText(
				"Replied",
				"m_1",
				[receipt("api", "queued", { detail: OFFLINE_INBOX_DETAIL })],
				s,
			),
		).toBe(`✓ Replied m_1 to agent:api · queued (${OFFLINE_INBOX_DETAIL})`);
		expect(
			sentText(
				"Sent",
				"m_1",
				[
					receipt("a", "delivered"),
					receipt("b", "delivered"),
					receipt("c", "queued"),
					receipt("d", "refused", { detail: "inbound refuse" }),
				],
				s,
			).split("\n"),
		).toEqual([
			"! Sent m_1 to 4 agents · 2 delivered, 1 queued, 1 refused",
			"  - agent:d refused (inbound refuse)",
		]);
		expect(
			sentText(
				"Sent",
				"m_1",
				[receipt("a", "failed"), receipt("b", "failed")],
				s,
			).startsWith("✗ "),
		).toBe(true);
		expect(
			sentText(
				"Sent",
				"m_1",
				[receipt("a", "delivered"), receipt("b", "sent")],
				s,
				true,
			).split("\n").length,
		).toBe(3);
	});

	test("agentsTable aligns columns, toggles verbose fields & handles empty results", () => {
		const out = agentsTable(
			[agent("a", { activity: "reviewing" }), agent("longer-name")],
			"*",
			s,
		).split("\n");
		expect(out.length).toBe(3);
		expect(out[0]).toMatch(/^agent:a +\[claude\] +idle +pulsar@main #12$/);
		expect(out[1]).toBe("  ↳ reviewing");
		expect(out[0]?.indexOf("[claude]")).toBe(out[2]?.indexOf("[claude]"));
		expect(out.join("\n")).not.toContain("agent:claude:a");

		const verbose = agentsTable([agent("a")], "project=pulsar", s, true);
		for (const needle of [
			"1 agent (project=pulsar)",
			"agent:claude:a",
			"role:reviewer",
		])
			expect(verbose).toContain(needle);
		expect(agentsTable([], "x", s)).toBe('No live agents match "x".');
	});
});
