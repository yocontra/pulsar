import type * as W from "../../src/http/wire.ts";
import type { MockAgent } from "./data.ts";

let mode: "ok" | "logged_out" | "not_found" = "ok";
const ISSUES: Record<number, Omit<W.IssueInfo, "number">> = {
	1378: {
		title: "Token refresh races with logout",
		state: "open",
		stateReason: null,
		url: "https://github.com/acme/apparish/issues/1378",
		labels: [
			{ name: "bug", color: "d73a4a" },
			{ name: "auth", color: "0e8a16" },
			{ name: "good first issue", color: "7057ff" },
		],
		assignees: ["octo", "mona"],
		author: "reporter",
		truncated: true,
		updatedAt: "2026-11-20T10:00:00Z",
		body: "When a refresh is in flight and the user logs out, the old token is\nwritten back and the session **comes back to life**.\n\n### Steps\n1. Sign in\n2. Wait for the refresh\n3. Log out during the refresh\n\n```ts\nawait refresh(); // writes the stale token\n```\n\nSee the [auth notes](https://example.com/notes).",
	},
};

export function issueDetails(a: MockAgent, id: string): W.IssueDetails {
	const t = a.tags.find((x) => x.startsWith("issue:"));
	const n = t ? Number(t.slice(6)) : Number.NaN;
	if (!Number.isSafeInteger(n) || n <= 0)
		return { agent: id, number: null, issue: null, reason: "no_issue" };
	const base = {
		agent: id,
		number: n,
		source: a.tags.includes(`branch:fix-${n}`) ? "branch" : "tag",
	} as const;
	if (mode === "logged_out")
		return { ...base, issue: null, reason: "gh_logged_out" };
	const known = ISSUES[n];
	return mode === "not_found" || !known
		? { ...base, issue: null, reason: "not_found" }
		: { ...base, issue: { number: n, ...known } };
}
export function issueControl(b: { mode?: unknown }) {
	mode = b.mode === "logged_out" || b.mode === "not_found" ? b.mode : "ok";
	return { mode };
}
