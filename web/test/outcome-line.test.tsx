import "./window-shim.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentRow, AttentionItem } from "../src/api/types.ts";
import { NextRequest } from "../src/approval/OutcomeLine.tsx";
import { attention } from "../src/lib/store.ts";

const agent: AgentRow = {
	id: "a1",
	name: "agent",
	machine: "studio",
	harness: "claude",
	state: "needs-you",
	stateSince: Date.now(),
};

function requestItem(
	requestId: string,
	overrides: Partial<NonNullable<AttentionItem["approval"]>> = {},
): AttentionItem {
	return {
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
			...overrides,
		},
	};
}

describe("NextRequest visibility", () => {
	const previous = attention.peek();
	afterEach(() => {
		attention.value = previous;
	});

	test("hides Next request when no actionable follow-up exists", () => {
		attention.value = [];
		expect(renderToStaticMarkup(<NextRequest requestId="current" />)).toBe("");

		attention.value = [
			requestItem("current"),
			requestItem("answered", { state: "allowed" }),
			requestItem("expired", { expiresAt: 1 }),
			requestItem("readonly", { readOnly: true }),
		];
		expect(renderToStaticMarkup(<NextRequest requestId="current" />)).toBe("");
	});

	test("shows Next request when another pending request exists", () => {
		attention.value = [requestItem("current"), requestItem("pending-next")];
		const html = renderToStaticMarkup(<NextRequest requestId="current" />);
		expect(html).toContain("Next request");
	});
});
