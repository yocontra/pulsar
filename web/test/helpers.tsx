import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
	AgentRow,
	Approval,
	AttentionItem,
	TranscriptEvent,
	TreeNode,
} from "../src/api/types.ts";

/** Renders a React element to static HTML markup. */
export const html = (el: ReactElement) => renderToStaticMarkup(el);

/** Extracts normalized visible text from static HTML markup. */
export const visible = (markup: string) =>
	markup
		.replace(/<[^>]+>/g, " ")
		.replace(/&quot;/g, '"')
		.replace(/&#x27;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/\s+/g, " ");

export const text = visible;

export const makeAgentRow = (
	id: string,
	extra: Partial<AgentRow> = {},
): AgentRow =>
	({
		id,
		name: id,
		machineId: "m1",
		machine: "studio",
		address: `m1/${id}`,
		state: "idle",
		stateSince: 0,
		needsYou: null,
		wake: "wakes",
		hasTranscript: true,
		canStop: true,
		...extra,
	}) as AgentRow;

export const makeTreeLeaf = (
	id: string,
	extra: Partial<AgentRow> = {},
): TreeNode => ({
	id: `n:${id}`,
	kind: "agent",
	label: id,
	selector: `id=${id}`,
	machineId: "m1",
	machine: "studio",
	project: null,
	link: null,
	rollup: null,
	childCount: 0,
	agent: makeAgentRow(id, extra),
});

export const makeTranscriptEvent = (
	id: string,
	ts: number,
	extra: Partial<TranscriptEvent> = {},
): TranscriptEvent =>
	({
		id,
		ts,
		role: "assistant",
		kind: "text",
		text: id,
		...extra,
	}) as TranscriptEvent;

export const makeApproval = (over: Partial<Approval> = {}): Approval => ({
	requestId: "apr_1",
	kind: "permission",
	agentId: "a1",
	machine: "studio",
	tool: "Bash",
	input: {},
	inputHash: "sha256:abc",
	cwd: "/Users/me/Projects/apparish",
	branch: "fix-1378",
	createdAt: 0,
	expiresAt: 0,
	state: "pending",
	sessionRules: [],
	...over,
});

export const makeAttentionItem = (
	over: Partial<AttentionItem> = {},
): AttentionItem => ({
	id: "studio/claude:s1@0",
	kind: "terminal",
	agent: makeAgentRow("claude:s1"),
	title: "Waiting in the terminal: permission prompt",
	createdAt: 0,
	...over,
});
