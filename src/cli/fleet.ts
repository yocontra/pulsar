import { agentAddr } from "../agent-addr.ts";
import { clip } from "../cli-format.ts";
import type { FleetStatus } from "../http/wire.ts";
import type { Style } from "../style.ts";

type Limit = NonNullable<FleetStatus["limits"]>["limits"][number];

// An account that is an opaque id tells the user nothing.
const opaque = (text: string) =>
	/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text) || /^[0-9a-f]{16,}$/i.test(text);

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

// The account is noise when it is an id, or when it repeats the harness or
// the plan (Antigravity makes the account from the plan name).
function accountAdds(l: Limit): boolean {
	const account = slug(l.account);
	return (
		account !== "" &&
		!opaque(l.account) &&
		!account.startsWith(slug(l.harness)) &&
		!(l.plan && slug(l.plan).includes(account))
	);
}

function limitRows(fleet: FleetStatus): [string, string][] {
	const limits = fleet.limits?.limits ?? [];
	const names = new Map(fleet.machines.map((m) => [m.id, m.name]));
	const manyMachines = new Set(limits.map((l) => l.machine)).size > 1;
	// Detail 0 is the short label. Equal labels get the account (1), then the
	// window (2), so that two rows never read the same.
	const label = (l: Limit, detail: number) => {
		const account =
			accountAdds(l) || (detail >= 1 && l.account && !opaque(l.account))
				? ` ${l.account}`
				: "";
		const machine = manyMachines
			? (names.get(l.machine) ?? (opaque(l.machine) ? null : l.machine))
			: null;
		const window =
			detail >= 2 && l.window ? ` (${l.window.replace(/[_-]+/g, " ")})` : "";
		return `${l.harness}${account}${l.plan ? ` (${l.plan})` : ""}${machine ? ` on ${machine}` : ""} · ${l.label}${window}`;
	};
	const labels = limits.map((l) => label(l, 0));
	for (const detail of [1, 2]) {
		const seen = new Map<string, number>();
		for (const text of labels) seen.set(text, (seen.get(text) ?? 0) + 1);
		limits.forEach((l, i) => {
			if ((seen.get(labels[i]!) ?? 0) > 1) labels[i] = label(l, detail);
		});
	}
	return limits.map((l, i) => [
		labels[i]!,
		l.reached
			? "limit reached"
			: l.usedPercent !== null
				? `${Math.round(l.usedPercent)}% used`
				: "ok",
	]);
}

/**
 * The text of `pulsar fleet`. `width` is the terminal width: with a width, a
 * long line is cut at a word and ends with "…"; without one, nothing is cut.
 */
export function fleetTable(
	fleet: FleetStatus,
	view: "fleet" | "overlaps" | "limits",
	s: Style,
	width?: number,
): string {
	const lines: string[] = [];
	const fit = (text: string) => (width ? clip(text, width) : text);
	const plural = (n: number, word: string) =>
		`${n} ${word}${n === 1 ? "" : "s"}`;
	if (view === "fleet") {
		lines.push(s.heading(`Machines (${fleet.machines.length})`));
		for (const m of fleet.machines) {
			const state = m.online ? s.ok("online") : s.dim("offline");
			const needs = m.needsYou ? `, ${m.needsYou} need you` : "";
			lines.push(
				`  ${s.bold(m.name)} ${state} ${s.dim("·")} ${plural(m.totalAgents, "agent")}, ${m.busyAgents} busy${needs}, load ${Math.round(m.loadRatio * 100)}%`,
			);
		}
	}
	if (view === "fleet" || view === "overlaps") {
		if (fleet.overlaps.length === 0)
			lines.push(`${s.heading("File overlaps")} ${s.dim("none")}`);
		else {
			lines.push(s.heading(`File overlaps (${fleet.overlaps.length})`));
			for (const o of fleet.overlaps.slice(0, 20)) {
				lines.push(`  ${s.dim(`[${o.project}]`)} ${o.path}`);
				lines.push(
					`    ${s.dim(o.agents.map((a) => `${agentAddr(a.name)} on ${a.machine}`).join(", "))}`,
				);
			}
			if (fleet.overlaps.length > 20)
				lines.push(s.dim(`  and ${fleet.overlaps.length - 20} more`));
		}
	}
	if (view === "fleet" || view === "limits") {
		const rows = limitRows(fleet);
		if (rows.length === 0)
			lines.push(`${s.heading("Limits")} ${s.dim("no usage data yet")}`);
		else {
			lines.push(s.heading("Limits"));
			const pad = Math.max(...rows.map(([label]) => label.length));
			for (const [label, used] of rows)
				lines.push(
					`  ${label.padEnd(pad)}  ${used === "limit reached" ? s.warn(used) : used}`,
				);
		}
	}
	if (view === "fleet" && fleet.agents.length > 0) {
		lines.push(s.heading(`Agents (${fleet.agents.length})`));
		for (const a of fleet.agents.slice(0, 25)) {
			const place = `${a.machine}${a.project ? `/${a.project}` : ""}`;
			const head = `  ${agentAddr(a.name)} ${a.state} ${place}`;
			const summary = a.rollingSummary?.replace(/\s+/g, " ").trim();
			const plain = fit(summary ? `${head} · ${summary}` : head);
			lines.push(
				plain.startsWith(head)
					? `  ${s.bold(agentAddr(a.name))} ${s.status(a.state)} ${s.dim(place)}${plain.slice(head.length)}`
					: plain,
			);
		}
		if (fleet.agents.length > 25)
			lines.push(s.dim(`  and ${fleet.agents.length - 25} more`));
	}
	return lines.join("\n");
}
