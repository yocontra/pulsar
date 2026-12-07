import { style as s } from "../style.ts";
import type { Action, ActionKind } from "./actions.ts";

const LABEL: Record<ActionKind, [string, string]> = {
	mcp: ["MCP server", "MCP servers"],
	extension: ["extension", "extensions"],
	hook: ["hook", "hooks"],
	skill: ["skill", "skills"],
	setting: ["setting", "settings"],
	command: ["`pulsar` command", "`pulsar` commands"],
};
const KIND_ORDER = Object.keys(LABEL) as ActionKind[];

/** "MCP server · 9 hooks · 2 skills": what a set of actions adds, by kind. */
export function kindSummary(actions: readonly Pick<Action, "kind">[]): string {
	const counts = new Map<ActionKind, number>();
	for (const a of actions) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
	return KIND_ORDER.filter((k) => counts.has(k))
		.map((k) => {
			const n = counts.get(k) ?? 0;
			const [one, many] = LABEL[k];
			// "MCP server", but "1 hook": a count reads oddly only on the one-offs.
			return n === 1
				? k === "mcp" || k === "command"
					? one
					: `1 ${one}`
				: `${n} ${many}`;
		})
		.join(" · ");
}

/** Actions grouped by client, in first-seen order. */
export function byClient<T extends Pick<Action, "client">>(
	actions: readonly T[],
): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const a of actions) {
		const list = groups.get(a.client);
		if (list) list.push(a);
		else groups.set(a.client, [a]);
	}
	return groups;
}

/** One plan or result row: `  [client]  what  note`, aligned by `columns`. */
export interface Row {
	client: string;
	text: string;
	note?: string;
	mark?: string;
}

/**
 * Aligned rows. `width`: the client column's width, so rows printed one at a
 * time (as each agent is configured) still line up.
 */
export function rows(list: readonly Row[], width = 0): string[] {
	const pad = (r: Row) => " ".repeat(Math.max(0, width - r.client.length - 2));
	return s
		.columns(
			list.map((r) => [
				`  ${r.mark ? `${r.mark} ` : ""}${s.harness(r.client)}${pad(r)}`,
				s.inlineCode(r.text),
				r.note ? s.dim(r.note) : "",
			]),
		)
		.map((l) => l.trimEnd());
}
