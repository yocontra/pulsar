import type { CommandEntry } from "../api/types.ts";
import type { Target } from "./target.ts";

export function composerCommandAgent(target: Target, viaParent = false) {
	if (viaParent) return null;
	if (target.kind === "agent") return target.agent;
	if (target.kind !== "ids" || target.ids.length !== 1) return null;
	return target.commandAgent?.id === target.ids[0] ? target.commandAgent : null;
}

const LINE = /^\/[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}(?: +[^\n]*)?$/;

export function commandLine(text: string): string | null {
	const t = text.trim();
	if (!t.startsWith("/") || t.includes("\n") || t.length > 4000) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters make it a message.
	if (/[\x00-\x1f\x7f]/.test(t)) return null;
	return LINE.test(t) ? t : null;
}

export function slashToken(
	value: string,
	caret: number,
): { q: string; end: number } | null {
	const m = /^\/([^\s]*)/.exec(value);
	if (!m) return null;
	const end = m[0].length;
	return caret <= end && caret >= 1 ? { q: m[1]!, end } : null;
}

function score(name: string, q: string): number | null {
	if (!q) return 0;
	const n = name.toLowerCase();
	if (n === q) return 0;
	if (n.startsWith(q)) return 1;
	if (new RegExp(`[:_.-]${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(n))
		return 2;
	if (n.includes(q)) return 3;
	let i = 0;
	for (const ch of n) if (ch === q[i]) i++;
	return i === q.length ? 4 + (n.length - q.length) / 100 : null;
}

export function rankCommands(
	list: CommandEntry[],
	q: string,
	recent: string[] = [],
): CommandEntry[] {
	const query = q.toLowerCase();
	const scored: Array<[CommandEntry, number]> = [];
	for (const c of list) {
		let s = score(c.name, query);
		if (
			s === null &&
			query.length > 1 &&
			c.description.toLowerCase().includes(query)
		)
			s = 10;
		if (s === null) continue;
		const r = recent.indexOf(c.name);
		if (r >= 0) s -= 1 - r / 100;
		if (!query && c.source !== "builtin" && r < 0) s += 0.5;
		if (needsTerminal(c)) s += 20;
		scored.push([c, s]);
	}
	scored.sort((a, b) => a[1] - b[1] || a[0].name.localeCompare(b[0].name));
	return scored.map(([c]) => c);
}

export function insertText(c: CommandEntry): string {
	return `/${c.name} `;
}

export function needsTerminal(c: CommandEntry): boolean {
	return !!c.terminalOnly || (c.dialog === true && !c.args);
}

const DRASTIC = new Set([
	"exit",
	"quit",
	"clear",
	"new",
	"restart",
	"background",
	"logout",
	"resume",
	"handoff",
	"archive",
	"delete",
]);

export function isDrastic(c: CommandEntry): boolean {
	return DRASTIC.has(c.name);
}

export function requiresArgs(c: CommandEntry): boolean {
	if (c.argumentChoices?.length) return true;
	if (!c.args) return false;
	return /<[^>]+>/.test(c.args) || c.dialog === true;
}

export function partitionCommands(
	items: CommandEntry[],
	recent: string[] = [],
): {
	recent: CommandEntry[];
	commands: CommandEntry[];
	skills: CommandEntry[];
	terminalOnly: CommandEntry[];
} {
	const runnable: CommandEntry[] = [];
	const terminalOnly: CommandEntry[] = [];
	for (const c of items) {
		if (needsTerminal(c)) terminalOnly.push(c);
		else runnable.push(c);
	}
	const recentSet = new Set(recent);
	const recentItems = runnable
		.filter((c) => recentSet.has(c.name))
		.sort((a, b) => recent.indexOf(a.name) - recent.indexOf(b.name));
	const rest = runnable.filter((c) => !recentSet.has(c.name));
	return {
		recent: recentItems,
		commands: rest.filter((c) => !c.skill),
		skills: rest.filter((c) => c.skill),
		terminalOnly,
	};
}

export function runsInOneTap(c: CommandEntry): boolean {
	return (
		!c.args &&
		!c.argumentChoices?.length &&
		!c.dialog &&
		!c.terminalOnly &&
		!c.skill &&
		!DRASTIC.has(c.name)
	);
}
