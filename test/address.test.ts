import { describe, expect, test } from "bun:test";
import {
	agentAddr,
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
import { RpcError } from "../src/rpc.ts";

describe("canonical bus addresses", () => {
	test("parses all six canonical address kinds", () => {
		expect(parseAddress("agent:codex@pulsar")).toEqual({
			kind: "agent",
			target: "codex@pulsar",
		});
		// Splits only on the first colon so harness/pool IDs survive intact.
		expect(parseAddress("agent:studio/claude:sess-123")).toEqual({
			kind: "agent",
			target: "studio/claude:sess-123",
		});
		expect(parseAddress("room:auth-committee")).toEqual({
			kind: "room",
			slug: "auth-committee",
		});
		expect(parseAddress("operator")).toEqual({ kind: "operator" });
		expect(parseAddress("operator:eric")).toEqual({
			kind: "operator",
			login: "eric",
		});
		const sel = parseAddress("select:project=pulsar harness=codex");
		expect(sel.kind).toBe("select");
		if (sel.kind === "select") {
			expect(sel.raw).toBe("project=pulsar harness=codex");
			expect(sel.selector.kind).toBe("terms");
		}
		expect(parseAddress("select:*")).toMatchObject({
			kind: "select",
			raw: "*",
			selector: { kind: "all" },
		});
		expect(parseAddress("lane:ci_fixes-1")).toEqual({
			kind: "lane",
			slug: "ci_fixes-1",
		});
		expect(parseAddress("schedule:nightly-audit")).toEqual({
			kind: "schedule",
			id: "nightly-audit",
		});
	});

	test("rejects unprefixed, empty, and malformed addresses", () => {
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
		]) {
			expect(() => parseAddress(bad)).toThrow(RpcError);
		}
	});

	test("parses wait targets and rejects bare idle:<agent>", () => {
		expect(parseWaitTarget("message")).toEqual({ kind: "message" });
		expect(parseWaitTarget("idle:agent:claude:abc")).toEqual({
			kind: "idle",
			target: "claude:abc",
		});
		expect(parseWaitTarget("reply:m_abc123")).toEqual({
			kind: "reply",
			messageId: "m_abc123",
		});
		expect(parseWaitTarget("room:auth")).toEqual({
			kind: "room",
			slug: "auth",
		});
		expect(parseWaitTarget("lane:fixes")).toEqual({
			kind: "lane",
			slug: "fixes",
		});
		expect(parseWaitTarget("lane:fixes:ready")).toEqual({
			kind: "lane",
			slug: "fixes",
			mode: "ready",
		});
		expect(parseWaitTarget("lane:fixes:done")).toEqual({
			kind: "lane",
			slug: "fixes",
			mode: "done",
		});
		expect(() => parseWaitTarget("idle:claude@pulsar")).toThrow(RpcError);
		expect(() => parseWaitTarget("reply:")).toThrow(RpcError);
		expect(() => parseWaitTarget("nope")).toThrow(RpcError);
	});

	test("formats and strips prefixes idempotently", () => {
		expect(agentAddr("codex:1")).toBe("agent:codex:1");
		expect(agentAddr("agent:codex:1")).toBe("agent:codex:1");
		expect(roomAddr("design")).toBe("room:design");
		expect(operatorAddr()).toBe("operator");
		expect(operatorAddr("ada")).toBe("operator:ada");
		expect(selectAddr("*")).toBe("select:*");
		expect(laneAddr("ci")).toBe("lane:ci");
		expect(scheduleAddr("s1")).toBe("schedule:s1");
		expect(stripAgentPrefix("agent:claude:1")).toBe("claude:1");
		expect(stripAgentPrefix("claude:1")).toBe("claude:1");
		expect(formatAddress(parseAddress("agent:studio/pi:9"))).toBe(
			"agent:studio/pi:9",
		);
	});

	test("reserves address kind words as agent names", () => {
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
		]) {
			expect(RESERVED_ADDRESS_NAMES.has(word)).toBe(true);
		}
	});
});
