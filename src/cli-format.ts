/**
 * Compact text for people at a terminal (`pulsar ls`, `send`, `reply`).
 * Agents get the fuller `format.ts` text through MCP, which the app's
 * transcript cards also parse; this module changes neither.
 */

import { agentAddr, operatorAddr } from "./address.ts";
import {
	isOfflineInboxDetail,
	receiptLabel,
	summarizeReceipts,
} from "./receipt-label.ts";
import { OPERATOR_ID } from "./service/caller.ts";
import type { Style } from "./style.ts";
import { isAutoTag } from "./tags.ts";
import type { PublicAgent, Receipt } from "./types.ts";

/**
 * `✓ Sent m_x to codex@api · delivered`, or for many recipients
 * `✓ Sent m_x to 5 agents · 4 delivered, 1 queued`, then a line for each
 * recipient that did not get it (every recipient with `verbose`).
 */
function cliRecipient(r: Receipt): string {
	if (r.agentId === OPERATOR_ID || r.agentId.startsWith("user:")) {
		const login = r.agentId.startsWith("user:")
			? r.agentId.slice(5)
			: undefined;
		return operatorAddr(login);
	}
	if (r.agentName === "Personal agent") return r.agentName;
	return agentAddr(r.agentName);
}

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

/** Where an agent works: `project@branch`, plus worktree, PR and issue. */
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

/**
 * `pulsar ls`: one aligned line per agent, its activity under it. Ids and
 * self-set tags only with `verbose`.
 */
export function agentsTable(
	agents: readonly PublicAgent[],
	selector: string,
	s: Style,
	verbose = false,
): string {
	if (agents.length === 0) return s.dim(`No live agents match "${selector}".`);
	const rows: string[][] = [];
	const notes: (string | null)[] = [];
	for (const a of agents) {
		const selfTags = a.tags.filter(
			(t) => !(isAutoTag(t) || /^(pr|issue):/.test(t)),
		);
		const flags = [
			a.capabilities?.surface === "managed-acp" ? s.cyan("managed ACP") : null,
			a.capabilities?.host ? s.dim(`on ${a.capabilities.host}`) : null,
			a.reach === "push" ? null : s.dim("pull-only"),
			a.registered ? null : s.dim("not running Pulsar"),
			a.inbound !== "accept" ? s.warn(`inbound ${a.inbound}`) : null,
			verbose && selfTags.length ? s.dim(selfTags.join(",")) : null,
			verbose ? s.id(agentAddr(a.id)) : null,
		].filter(Boolean);
		rows.push([
			s.bold(agentAddr(a.name)),
			s.harness(a.harness),
			s.status(a.status),
			s.dim(where(a)),
			[a.model ? s.dim(a.model) : null, ...flags].filter(Boolean).join(" "),
		]);
		const note = a.activity ?? a.rollingSummary;
		notes.push(note ? `  ${s.dim("↳")} ${note}` : null);
	}
	const lines = s.columns(rows).map((l) => l.trimEnd());
	const out = lines.flatMap((l, i) => (notes[i] ? [l, notes[i]] : [l]));
	const head =
		selector === "*" || selector === "select:*"
			? ""
			: `${s.dim(`${agents.length} agent${agents.length === 1 ? "" : "s"} (${selector})`)}\n`;
	return `${head}${out.join("\n")}`;
}
