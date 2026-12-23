import { describe, expect, test } from "bun:test";
import {
	formatAddress,
	laneAddr,
	operatorAddr,
	parseAddress,
	parseWaitTarget,
	RESERVED_ADDRESS_NAMES,
	roomAddr,
	scheduleAddr,
	selectAddr,
	stripAgentPrefix,
} from "../src/address.ts";
import { agentAddr } from "../src/agent-addr.ts";
import { RpcError } from "../src/rpc.ts";

describe("canonical bus addresses", () => {
	test.each([
		["agent:codex@pulsar", { kind: "agent", target: "codex@pulsar" }],
		[
			"agent:studio/claude:sess-123",
			{ kind: "agent", target: "studio/claude:sess-123" },
		],
		["room:auth-committee", { kind: "room", slug: "auth-committee" }],
		["operator", { kind: "operator" }],
		["operator:eric", { kind: "operator", login: "eric" }],
		[
			"select:project=pulsar harness=codex",
			{
				kind: "select",
				raw: "project=pulsar harness=codex",
				selector: { kind: "terms" },
			},
		],
		["select:*", { kind: "select", raw: "*", selector: { kind: "all" } }],
		["lane:ci_fixes-1", { kind: "lane", slug: "ci_fixes-1" }],
		["schedule:nightly-audit", { kind: "schedule", id: "nightly-audit" }],
	] as const)("parses %s", (raw, expected) => {
		expect(parseAddress(raw)).toMatchObject(expected);
	});

	test("rejects malformed addresses & wait targets, formats prefixes & reserves keywords", () => {
		for (const bad of [
			"",
			"   ",
			"*",
			"codex@pulsar",
			"project=pulsar",
			"claude:abc123",
			"agent:",
			"operator:",
			"room:UpperCase",
			"room:bad slug",
			"lane:",
			"lane:bad/slug",
			"select:",
			"schedule:",
			"unknown:foo",
		])
			expect(() => parseAddress(bad)).toThrow(RpcError);

		for (const [raw, expected] of [
			["message", { kind: "message" }],
			["idle:agent:claude:abc", { kind: "idle", target: "claude:abc" }],
			["reply:m_abc123", { kind: "reply", messageId: "m_abc123" }],
			["room:auth", { kind: "room", slug: "auth" }],
			["lane:fixes", { kind: "lane", slug: "fixes" }],
			["lane:fixes:ready", { kind: "lane", slug: "fixes", mode: "ready" }],
			["lane:fixes:done", { kind: "lane", slug: "fixes", mode: "done" }],
		] as const)
			expect(parseWaitTarget(raw)).toEqual(expected);
		for (const bad of ["idle:claude@pulsar", "reply:", "nope"])
			expect(() => parseWaitTarget(bad)).toThrow(RpcError);

		expect([
			agentAddr("codex:1"),
			agentAddr("agent:codex:1"),
			roomAddr("design"),
			operatorAddr(),
			operatorAddr("ada"),
			selectAddr("*"),
			laneAddr("ci"),
			scheduleAddr("s1"),
			stripAgentPrefix("agent:claude:1"),
			stripAgentPrefix("claude:1"),
			formatAddress(parseAddress("agent:studio/pi:9")),
		]).toEqual([
			"agent:codex:1",
			"agent:codex:1",
			"room:design",
			"operator",
			"operator:ada",
			"select:*",
			"lane:ci",
			"schedule:s1",
			"claude:1",
			"claude:1",
			"agent:studio/pi:9",
		]);

		for (const word of [
			"operator",
			"user",
			"human",
			"system",
			"agent",
			"room",
			"select",
			"lane",
			"schedule",
		])
			expect(RESERVED_ADDRESS_NAMES.has(word)).toBe(true);
	});
});
