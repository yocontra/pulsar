import "./window-shim.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentRow, AttentionItem } from "../src/api/types.ts";
import { NextRequest } from "../src/approval/OutcomeLine.tsx";
import { attention } from "../src/lib/store.ts";

const agent = {
	id: "a1",
	name: "agent",
	machine: "studio",
	harness: "claude",
	state: "needs-you",
	stateSince: Date.now(),
} as AgentRow;
const item = (
	requestId: string,
	over: Partial<NonNullable<AttentionItem["approval"]>> = {},
): AttentionItem => ({
	id: requestId,
	kind: "approval",
	agent,
	title: `Request ${requestId}`,
	createdAt: Date.now(),
	approval: {
		requestId,
		agentId: agent.id,
		kind: "permission",
		state: "pending",
		expiresAt: Date.now() + 60_000,
		...over,
	},
});

describe("NextRequest visibility", () => {
	const previous = attention.peek();
	afterEach(() => {
		attention.value = previous;
	});

	test("hides without actionable follow-up and renders when another pending request exists", () => {
		attention.value = [];
		expect(renderToStaticMarkup(<NextRequest requestId="current" />)).toBe("");
		attention.value = [
			item("current"),
			item("answered", { state: "allowed" }),
			item("expired", { expiresAt: 1 }),
			item("readonly", { readOnly: true }),
		];
		expect(renderToStaticMarkup(<NextRequest requestId="current" />)).toBe("");
		attention.value = [item("current"), item("pending-next")];
		expect(renderToStaticMarkup(<NextRequest requestId="current" />)).toContain(
			"Next request",
		);
	});
});
