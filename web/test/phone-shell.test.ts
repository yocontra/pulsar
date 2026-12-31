import { expect, test } from "bun:test";
import type { AgentRow, Approval, AttentionItem } from "../src/api/types.ts";
import { requestText } from "../src/approval/requestText.ts";
import { canQuickDecide, confirmText } from "../src/mobile/needs-quick.ts";

const agent = { id: "a1", name: "claude@apparish" } as AgentRow;
const req = (over?: Partial<Approval>): AttentionItem => ({
	id: "r1",
	kind: "approval",
	agent,
	title: "Wants to run Bash",
	createdAt: 100,
	approval: {
		requestId: "r1",
		kind: "permission",
		agentId: "a1",
		machine: "studio",
		tool: "Bash",
		input: { command: "rm -rf dist && bun build" },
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

test("Inbox swipe answers only plain, pending permission requests", () => {
	expect(canQuickDecide(req(), 200)).toBe(true);
	// Expired, answered, read-only, guardrail and non-permission requests need
	// the full card.
	expect(canQuickDecide(req(), 301)).toBe(false);
	expect(canQuickDecide(req({ state: "allowed" }), 200)).toBe(false);
	expect(canQuickDecide(req({ readOnly: true }), 200)).toBe(false);
	expect(
		canQuickDecide(
			req({ guardrail: { pattern: "rm -rf" } as Approval["guardrail"] }),
			200,
		),
	).toBe(false);
	expect(canQuickDecide(req({ kind: "question" }), 200)).toBe(false);
	expect(canQuickDecide(req({ kind: "plan" }), 200)).toBe(false);
	// The Allow confirm must show the whole command.
	expect(
		canQuickDecide(req({ input: { command: "x".repeat(401) } }), 200),
	).toBe(false);
	expect(
		canQuickDecide({ ...req(), kind: "terminal", approval: undefined }, 200),
	).toBe(false);
});

test("a request with input that the Allow confirm does not show opens the card", () => {
	const quick = (input: Record<string, unknown>) =>
		canQuickDecide(req({ input }), 200);
	expect(quick({ query: "DROP TABLE users" })).toBe(false);
	expect(quick({ file_path: "/tmp/a.ts", content: "x".repeat(400) })).toBe(
		false,
	);
	// The confirm shows each short field.
	const input = { command: "ls", timeout: 5000, note: null, sandbox: false };
	expect(quick(input)).toBe(true);
	expect(confirmText(req({ input }))).toBe(
		"ls · timeout: 5000 · sandbox: false",
	);
});

test("requestText picks the command, path or URL of a request", () => {
	expect(requestText(req())).toBe("rm -rf dist && bun build");
	expect(requestText(req({ input: { file_path: "/tmp/a.ts" } }))).toBe(
		"/tmp/a.ts",
	);
	expect(requestText(req({ input: { url: "https://example.com" } }))).toBe(
		"https://example.com",
	);
	expect(requestText(req({ input: { other: 1 } }))).toBeNull();
});
