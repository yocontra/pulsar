import { agentAddr } from "./agent-addr.ts";
import { recipientLabel as cliRecipient } from "./format.ts";
import {
	isOfflineInboxDetail,
	receiptLabel,
	summarizeReceipts,
} from "./receipt-label.ts";
import type { Style } from "./style.ts";
import { isAutoTag } from "./tags.ts";
import type { PublicAgent, Receipt } from "./types.ts";

export function sentText(
	verb: string,
	id: string,
	receipts: readonly Receipt[],
	s: Style,
	verbose = false,
): string {
	const { counts, bad, labels } = summarizeReceipts(receipts);
	const mark =
		bad.length === receipts.length
			? s.sym.err
			: bad.length
				? s.sym.warn
				: s.sym.ok;
	const one = receipts.length === 1 ? receipts[0] : undefined;
	const head = `${mark} ${s.ok(verb)} ${s.id(id)} ${s.dim("to")} ${
		one ? s.bold(cliRecipient(one)) : `${receipts.length} agents`
	}`;
	const summary = one
		? `${s.status(labels[0] ?? "")}${one.via ? s.dim(` via ${one.via}`) : ""}${one.detail && (bad.length > 0 || isOfflineInboxDetail(one.detail)) ? s.dim(` (${one.detail})`) : ""}`
		: [...counts].map(([l, n]) => `${n} ${s.status(l)}`).join(s.dim(", "));
	const lines = [`${head} ${s.dim("·")} ${summary || s.dim("nobody")}`];
	if (!one)
		for (const r of verbose ? receipts : bad)
			lines.push(
				`  ${s.dim("-")} ${s.bold(cliRecipient(r))} ${s.status(receiptLabel(r))}${r.via ? s.dim(` via ${r.via}`) : ""}${r.detail ? s.dim(` (${r.detail})`) : ""}`,
			);
	return lines.join("\n");
}

function where(a: PublicAgent): string {
	const tag = (k: string) =>
		a.tags.find((t) => t.startsWith(`${k}:`))?.slice(k.length + 1);
	const worktree = tag("worktree");
	const pr = tag("pr");
	const issue = tag("issue");
	return [
		a.project ? `${a.project}${a.branch ? `@${a.branch}` : ""}` : a.branch,
		worktree ? `wt:${worktree}` : null,
		pr ? `#${pr}` : null,
		issue ? `issue ${issue}` : null,
	]
		.filter(Boolean)
		.join(" ");
}

type Paint = (text: string) => string;
interface Cell {
	text: string;
	paint: Paint;
}

export function clip(text: string, width: number): string {
	if (text.length <= width) return text;
	if (width <= 1) return width === 1 ? "…" : "";
	const cut = text.slice(0, width - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > width * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const AGENT_COLUMNS = [
	"Agent",
	"Harness",
	"Status",
	"Project",
	"Model",
	"Notes",
];
const NAME = 0;
const PROJECT = 3;
const MODEL = 4;
const NOTES = 5;
const GAP = 2;

/**
 * `width` is the terminal width. With a width, the table drops the model
 * column first, then cuts the project, the notes and the name until each line
 * fits. Without a width (a pipe or a file), nothing is cut.
 */
export function agentsTable(
	agents: readonly PublicAgent[],
	selector: string,
	s: Style,
	verbose = false,
	width?: number,
): string {
	if (agents.length === 0) return s.dim(`No live agents match "${selector}".`);
	const fit = width && !verbose ? Math.max(width, 40) : undefined;
	const rows: Cell[][] = [];
	const notes: (string | null)[] = [];
	for (const a of agents) {
		const selfTags = a.tags.filter(
			(t) => !(isAutoTag(t) || /^(pr|issue):/.test(t)),
		);
		const flags: Cell[] = [];
		const flag = (text: string | null | false | undefined, paint: Paint) => {
			if (text) flags.push({ text, paint });
		};
		flag(a.capabilities?.surface === "managed-acp" && "managed ACP", s.cyan);
		flag(a.capabilities?.host && `on ${a.capabilities.host}`, s.dim);
		flag(a.reach !== "push" && "pull-only", s.dim);
		flag(!a.registered && "no Pulsar connection", s.dim);
		flag(a.inbound !== "accept" && `inbound ${a.inbound}`, s.warn);
		flag(verbose && selfTags.join(","), s.dim);
		flag(verbose && agentAddr(a.id), s.id);
		const flagText = flags.map((f) => f.text).join(" ");
		rows.push([
			{ text: agentAddr(a.name), paint: s.bold },
			{ text: `[${a.harness}]`, paint: () => s.harness(a.harness) },
			{ text: a.status, paint: s.status },
			{ text: where(a), paint: s.dim },
			{ text: a.model ?? "", paint: s.dim },
			{
				text: flagText,
				// Paint each flag when the cell is whole; a cut cell is dim.
				paint: (text) =>
					text === flagText
						? flags.map((f) => f.paint(f.text)).join(" ")
						: s.dim(text),
			},
		]);
		const note = a.activity ?? a.rollingSummary;
		notes.push(note ? note.replace(/\s+/g, " ").trim() : null);
	}
	const widths = AGENT_COLUMNS.map((head, i) => {
		const widest = Math.max(...rows.map((r) => r[i]!.text.length));
		return widest ? Math.max(widest, head.length) : 0;
	});
	const total = () =>
		widths.reduce((sum, w) => sum + w, 0) +
		GAP * (widths.filter(Boolean).length - 1);
	if (fit) {
		if (total() > fit) widths[MODEL] = 0;
		for (const [col, floor] of [
			[PROJECT, 12],
			[NOTES, 10],
			[NAME, 16],
			[NOTES, 0],
			[PROJECT, 0],
		] as const) {
			const over = total() - fit;
			if (over <= 0) break;
			const next = Math.min(widths[col]!, Math.max(floor, widths[col]! - over));
			// A column narrower than its heading is not worth its gap.
			widths[col] = next < AGENT_COLUMNS[col]!.length && floor === 0 ? 0 : next;
		}
	}
	const shown = widths.map((w, i) => (w ? i : -1)).filter((i) => i >= 0);
	const line = (cells: readonly Cell[]) =>
		shown
			.map((col, at) => {
				const text = clip(cells[col]!.text, widths[col]!);
				const pad = at === shown.length - 1 ? 0 : widths[col]! - text.length;
				return `${cells[col]!.paint(text)}${" ".repeat(pad)}`;
			})
			.join(" ".repeat(GAP))
			.trimEnd();
	const out = [line(AGENT_COLUMNS.map((text) => ({ text, paint: s.dim })))];
	rows.forEach((row, i) => {
		out.push(line(row));
		const note = notes[i];
		if (note) out.push(`  ${s.dim("↳")} ${fit ? clip(note, fit - 4) : note}`);
	});
	const count = `${agents.length} agent${agents.length === 1 ? "" : "s"}`;
	const scope =
		selector === "*" || selector === "select:*" ? "" : ` (${selector})`;
	out.push(s.dim(`${count}${scope}`));
	return out.join("\n");
}

export function formatWaitHint(
	cursor: string | number,
	opts?: { target?: string; command?: string; style?: Style },
): string {
	const cmd = opts?.command?.trim() || "pulsar";
	const target = opts?.target?.trim() ? ` ${opts.target.trim()}` : "";
	const line = `Next: ${cmd}${target} --wait --after ${cursor}`;
	return opts?.style ? opts.style.dim(line) : line;
}
