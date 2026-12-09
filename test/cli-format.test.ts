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

describe("sentText", () => {
	test("one recipient: one line with its state", () => {
		expect(
			sentText(
				"Sent",
				"m_1",
				[receipt("api", "delivered", { via: "push" })],
				s,
			),
		).toBe("✓ Sent m_1 to agent:api · delivered via push");
	});

	test("one offline recipient: includes the offline inbox hint", () => {
		expect(
			sentText(
				"Replied",
				"m_1",
				[receipt("api", "queued", { detail: OFFLINE_INBOX_DETAIL })],
				s,
			),
		).toBe(`✓ Replied m_1 to agent:api · queued (${OFFLINE_INBOX_DETAIL})`);
	});

	test("many recipients: counts, and lines only for those that did not get it", () => {
		const out = sentText(
			"Sent",
			"m_1",
			[
				receipt("a", "delivered"),
				receipt("b", "delivered"),
				receipt("c", "queued"),
				receipt("d", "refused", { detail: "inbound refuse" }),
			],
			s,
		);
		expect(out.split("\n")).toEqual([
			"! Sent m_1 to 4 agents · 2 delivered, 1 queued, 1 refused",
			"  - agent:d refused (inbound refuse)",
		]);
	});

	test("verbose lists every recipient; all failing is an error mark", () => {
		const r = [receipt("a", "failed"), receipt("b", "failed")];
		expect(sentText("Sent", "m_1", r, s).startsWith("✗ ")).toBe(true);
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
});

describe("agentsTable", () => {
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

	test("one aligned line per agent, its activity under it, no ids", () => {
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
	});

	test("verbose adds ids and self-set tags; a selector adds a count", () => {
		const out = agentsTable([agent("a")], "project=pulsar", s, true);
		expect(out).toContain("1 agent (project=pulsar)");
		expect(out).toContain("agent:claude:a");
		expect(out).toContain("role:reviewer");
	});

	test("no match", () => {
		expect(agentsTable([], "x", s)).toBe('No live agents match "x".');
	});
});
