import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { versionSkew } from "../../../../src/diagnostics/checks.ts";
import { api } from "../../api/client.ts";
import type {
	DiagCheck,
	DiagLevel,
	MachineDiagnostics,
} from "../../api/types.ts";
import { queryClient, useLiveEvent } from "../../data/hooks.ts";
import { apiErrorText } from "../../ds/index.ts";
import { route } from "../../lib/router.ts";

export const diagnosticsKey = ["diagnostics"] as const;

export const RECHECK_MS = 60_000;

export type MachineRow = MachineDiagnostics & { checking: boolean };

// The phone keeps the list mounted under a machine page, so two pages can
// run this hook. Only the page on screen starts a check; both show it.
let wantFresh = false;
let lastStart = 0;
let mounted = 0;

const shown = (arg: string) => {
	const r = route.value;
	return (
		r.view === "page" &&
		r.name === "diagnostics" &&
		(r.arg ?? "") === arg &&
		document.visibilityState === "visible"
	);
};

/** `arg` is the page's own route argument: the machine id, or "". */
export function useDiagnostics(arg = "") {
	const [startedAt, setStartedAt] = useState(() => Date.now());
	// A page pushed over the list reads what the list has: opening a machine
	// must not check every machine again.
	const [alone] = useState(() => mounted === 0);
	useEffect(() => {
		mounted++;
		return () => {
			mounted--;
			if (!mounted) wantFresh = false;
		};
	}, []);
	const list = useQuery(
		{
			queryKey: [...diagnosticsKey, "list"],
			queryFn: () => api.diagnostics(),
			staleTime: 15_000,
			retry: 1,
			refetchOnMount: alone,
		},
		queryClient,
	);
	const pending = list.data?.machines.filter((m) => m.pending) ?? [];
	const answers = useQueries(
		{
			queries: pending.map((m) => ({
				queryKey: [...diagnosticsKey, "machine", m.machineId],
				queryFn: () => api.machineDiagnostics(m.machineId, wantFresh),
				staleTime: 15_000,
				retry: false,
				refetchOnMount: alone,
			})),
		},
		queryClient,
	);
	// `asked`: the user pressed "Check again", so the page is shown.
	const recheck = (asked = false) => {
		if (!asked && !shown(arg)) return;
		wantFresh = true;
		lastStart = Date.now();
		setStartedAt(lastStart);
		void queryClient.invalidateQueries({ queryKey: diagnosticsKey });
	};
	const recheckRef = useRef(recheck);
	recheckRef.current = recheck;
	const lastRun = useRef(startedAt);
	lastRun.current = startedAt;
	useEffect(() => {
		const t = setInterval(() => recheckRef.current(), RECHECK_MS);
		const onVisible = () => {
			if (Date.now() - lastRun.current >= RECHECK_MS) recheckRef.current();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(t);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, []);
	useLiveEvent("machines", () => recheckRef.current());
	const byId = new Map(pending.map((m, i) => [m.machineId, answers[i]!]));
	const merged: MachineRow[] = (list.data?.machines ?? []).map((m) => {
		const a = byId.get(m.machineId);
		if (!a) return { ...m, checking: false };
		if (a.isError)
			return {
				...m,
				pending: false,
				checking: false,
				error: apiErrorText(a.error, "check this machine"),
			};
		if (a.data) return { ...a.data, checking: false };
		return { ...m, checking: true };
	});
	const { newest, upgrade } = versionSkew(merged);
	const machines = merged.map((m) => ({
		...m,
		upgrade: upgrade.has(m.name) ? upgradeText(m, newest) : null,
	}));
	const checking =
		list.isFetching ||
		machines.some((m) => m.checking) ||
		answers.some((a) => a.isFetching);
	return {
		list,
		machines,
		newest,
		checking,
		startedAt: Math.max(startedAt, lastStart),
		checkAgain: () => recheck(true),
	};
}

export type Diagnostics = ReturnType<typeof useDiagnostics>;

const GROUPS = ["daemon", "harnesses", "approvals", "remote access", "mesh"];
export const GROUP_LABEL: Record<string, string> = {
	daemon: "Daemon",
	harnesses: "Harnesses",
	approvals: "Approvals",
	"remote access": "Remote access",
	mesh: "Agent mesh",
};

export function grouped(checks: DiagCheck[]): [string, DiagCheck[]][] {
	const by = new Map<string, DiagCheck[]>();
	for (const c of checks) by.set(c.group, [...(by.get(c.group) ?? []), c]);
	const rank = (g: string) => {
		const i = GROUPS.indexOf(g);
		return i < 0 ? GROUPS.length : i;
	};
	return [...by].sort((a, b) => rank(a[0]) - rank(b[0]));
}

const RANK: Record<DiagLevel, number> = { bad: 0, note: 1, ok: 2 };

export function attention(checks: DiagCheck[]): DiagCheck[] {
	return checks
		.filter((c) => c.level !== "ok")
		.sort((a, b) => RANK[a.level] - RANK[b.level]);
}

export function passed(checks: DiagCheck[]): DiagCheck[] {
	return checks.filter((c) => c.level === "ok");
}

/** One sentence for a machine that runs an older Pulsar. */
export function upgradeText(
	m: { name: string; version: string | null },
	newest: string | null,
): string {
	const runs = m.version ? ` It runs ${m.version}` : "";
	const top = newest ? `the newest is ${newest}` : "";
	const detail =
		runs && top
			? `${runs}; ${top}.`
			: runs
				? `${runs}.`
				: top
					? ` ${top}.`
					: "";
	return `Upgrade Pulsar on ${m.name}.${detail.replace(/^ the/, " The")}`;
}

export type Health = "problems" | "notes" | "ok" | "unknown" | "checking";

const bad = (m: MachineRow) =>
	m.report?.checks.filter((c) => c.level === "bad").length ?? 0;

/** A machine the "Problems only" filter keeps: a failed check, or no report. */
export function hasProblem(m: MachineRow): boolean {
	if (m.checking) return false;
	return !m.report || m.report.checks.some((c) => c.level === "bad");
}

export function health(m: MachineRow): { tone: Health; label: string } {
	if (m.checking) return { tone: "checking", label: "Checking…" };
	if (!m.report) return { tone: "unknown", label: "No report" };
	const bad = m.report.checks.filter((c) => c.level === "bad").length;
	const notes = m.report.checks.filter((c) => c.level === "note").length;
	if (bad)
		return { tone: "problems", label: `${bad} problem${bad === 1 ? "" : "s"}` };
	if (notes)
		return { tone: "notes", label: `${notes} note${notes === 1 ? "" : "s"}` };
	// An older Pulsar is a note too, so the machine is not hidden as healthy.
	if (m.upgrade) return { tone: "notes", label: "Older Pulsar" };
	return { tone: "ok", label: "All checks passed" };
}

/** The groups of the machine list, in the order they are shown. */
export const GROUP_ORDER: Health[] = [
	"problems",
	"notes",
	"unknown",
	"checking",
	"ok",
];
export const HEALTH_LABEL: Record<Health, string> = {
	problems: "Problems",
	notes: "Notes",
	unknown: "No report",
	checking: "Checking",
	ok: "Healthy",
};

export interface MachineGroup {
	id: Health;
	label: string;
	machines: MachineRow[];
}

const byName = (a: MachineRow, b: MachineRow) =>
	Number(b.self) - Number(a.self) ||
	a.name.localeCompare(b.name, undefined, { numeric: true });

/**
 * The machines by state, problems first. A group with no machine is left
 * out. In a group: most problems first, then this machine, then by name.
 */
export function machineGroups(machines: MachineRow[]): MachineGroup[] {
	const by = new Map<Health, MachineRow[]>();
	for (const m of machines) {
		const { tone } = health(m);
		by.set(tone, [...(by.get(tone) ?? []), m]);
	}
	return GROUP_ORDER.flatMap((id) => {
		const list = by.get(id);
		if (!list) return [];
		return [
			{
				id,
				label: HEALTH_LABEL[id],
				machines: list.sort((a, b) => bad(b) - bad(a) || byName(a, b)),
			},
		];
	});
}

export type Shown = "all" | "problems";

export interface MachineFilter {
	shown: Shown;
	/** Only machines that run an older Pulsar. */
	older: boolean;
	/** Text the machine name must contain. */
	term: string;
}

export function pickMachines(
	machines: MachineRow[],
	f: MachineFilter,
): MachineRow[] {
	const term = f.term.trim().toLowerCase();
	return machines.filter(
		(m) =>
			(f.shown === "all" || hasProblem(m)) &&
			(!f.older || !!m.upgrade) &&
			(!term || m.name.toLowerCase().includes(term)),
	);
}

/**
 * Healthy machines start closed. They open when the user asks, when a
 * filter narrows the list, or when there is no other group to read.
 */
export function healthyOpen(
	asked: boolean | null,
	groups: MachineGroup[],
	narrowed: boolean,
): boolean {
	if (asked !== null) return asked;
	return narrowed || groups.every((g) => g.id === "ok");
}

/** The fleet note is a count; each machine says how to upgrade itself. */
export function olderText(n: number, newest: string | null): string | null {
	if (!n) return null;
	return `${n} machine${n === 1 ? " runs" : "s run"} an older Pulsar${newest ? ` (newest ${newest})` : ""}.`;
}

/** What is wrong with a machine, for its row in the list. */
export function rowProblem(m: MachineRow): string | null {
	if (m.checking) return null;
	const first = m.report?.checks.find((c) => c.level === "bad");
	if (first) return first.text;
	return !m.report && m.error ? plainCheck(m.error) : null;
}

export function uptime(s: number): string {
	const d = Math.floor(s / 86_400);
	const h = Math.floor((s % 86_400) / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (d) return `${d}d ${h}h`;
	if (h) return `${h}h ${m}m`;
	if (m) return `${m}m`;
	return `${Math.floor(s)}s`;
}

export function certLabel(days: number): string {
	if (days < 0) return `Expired ${-days} day${days === -1 ? "" : "s"} ago`;
	if (days === 0) return "Expires today";
	return `Expires in ${days} day${days === 1 ? "" : "s"}`;
}

export const TAILSCALE_LABEL: Record<string, string> = {
	running: "Running",
	stopped: "Stopped",
	"logged-out": "Logged out",
	"needs-approval": "Needs approval",
	"not-running": "Not running",
	missing: "Not installed",
};

// A file path in running text: `~/…` or `/a/b…`, up to a space or a bracket.
const PATH = /((?:~|(?<![\w.:/]))\/[\w.@-]+(?:\/[\w.@-]+)+\/?(?<!\.))/;

export function spans(text: string): { code: boolean; text: string }[] {
	return text
		.split(/(`[^`]+`)/)
		.filter(Boolean)
		.flatMap((t) =>
			t.length > 2 && t.startsWith("`") && t.endsWith("`")
				? [{ code: true, text: t.slice(1, -1) }]
				: t
						.split(PATH)
						.filter(Boolean)
						.map((x) => ({ code: PATH.test(x) && x.includes("/"), text: x })),
		);
}

/**
 * A short line as a sentence: a capital first letter and a full stop. For a
 * machine's error line only; the daemon sends each check as a sentence. The first word stays as it is when it is not a plain word (a
 * machine name, a path, a version).
 */
export function plainCheck(text: string): string {
	const t = text.trim();
	if (!t) return t;
	const first = /^[a-z]+(?=[\s:,]|$)/.test(t)
		? t.charAt(0).toUpperCase() + t.slice(1)
		: t;
	return /[.!?…:]$/.test(first) ? first : `${first}.`;
}

const PROGRAMS =
	/^(?:pulsar|npx|bunx|bun|npm|tailscale|headscale|tmux|brew|sudo|systemctl|launchctl|git)\s+\S/;

export function fixParts(
	fix: string,
): { code: boolean; command: boolean; text: string }[] {
	const parts = spans(fix);
	return parts.map((p, i) => ({
		...p,
		command:
			p.code &&
			(PROGRAMS.test(p.text) ||
				(i > 0 && /\b(?:re-?)?run\s*$/i.test(parts[i - 1]!.text))),
	}));
}
