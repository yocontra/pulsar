import { expect, test } from "bun:test";
import type { AgentRow, Approval, AttentionItem } from "../src/api/types.ts";
import {
	attentionAction,
	attentionTarget,
	groupAttention,
	nextAttention,
} from "../src/approval/attention.ts";

const agent = { id: "summary" } as AgentRow;
const req = (
	requestId: string,
	kind: Approval["kind"],
	over?: Partial<Approval>,
): AttentionItem => ({
	id: requestId,
	kind: "approval",
	agent,
	title: requestId,
	createdAt: 100,
	approval: {
		requestId,
		kind,
		agentId: "actual",
		machine: "studio",
		tool: "Fixture",
		input: {},
		inputHash: "",
		cwd: null,
		branch: null,
		createdAt: 100,
		expiresAt: 300,
		state: "pending",
		sessionRules: null,
		...over,
	},
});

test("groupAttention, attentionAction/Target, and nextAttention", () => {
	const q = req("question", "question");
	const p = req("plan", "plan");
	const perm = req("permission", undefined);
	const term = req("terminal", "question", { readOnly: true });
	expect(
		groupAttention([q, p, term, perm]).map(({ label, items }) => [
			label,
			attentionAction(items[0]!),
		]),
	).toEqual([
		["Permissions", "Review permission"],
		["Plans", "Review plan"],
		["Questions", "Answer"],
		["In the terminal", "View terminal"],
	]);
	expect(attentionTarget(q)).toBe("actual");

	const skipped = [
		req("current", "question"),
		req("answered", "plan", { state: "answered-locally" }),
		req("expired", "permission", { expiresAt: 150 }),
		term,
	];
	const pending = req("pending", "permission");
	const asked: AttentionItem = {
		id: "asked",
		kind: "asked",
		agent,
		title: "Manual question",
		createdAt: 150,
	};
	expect(nextAttention(skipped, "current", 200)).toBeUndefined();
	expect(nextAttention([...skipped, pending, asked], "current", 200)).toBe(
		pending,
	);
	expect(nextAttention([...skipped, asked], "current", 200)).toBe(asked);
});
