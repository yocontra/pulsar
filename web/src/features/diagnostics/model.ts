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

const shown = () => {
	const r = route.value;
	return (
		r.view === "page" &&
		r.name === "diagnostics" &&
		document.visibilityState === "visible"
	);
};

export function useDiagnostics() {
	const fresh = useRef(false);
	const [startedAt, setStartedAt] = useState(() => Date.now());
	const list = useQuery(
		{
			queryKey: [...diagnosticsKey, "list"],
			queryFn: () => api.diagnostics(),
			staleTime: 15_000,
			retry: 1,
		},
		queryClient,
	);
	const pending = list.data?.machines.filter((m) => m.pending) ?? [];
	const answers = useQueries(
		{
			queries: pending.map((m) => ({
				queryKey: [...diagnosticsKey, "machine", m.machineId],
				queryFn: () => api.machineDiagnostics(m.machineId, fresh.current),
				staleTime: 15_000,
				retry: false,
			})),
		},
		queryClient,
	);
	// `asked`: the user pressed "Check again", so the page is shown.
	const recheck = (asked = false) => {
		if (!asked && !shown()) return;
		fresh.current = true;
		setStartedAt(Date.now());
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
		startedAt,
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
	return { tone: "ok", label: "All checks passed" };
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
 * A check line from a machine, as a sentence: a capital first letter and a
 * full stop. The first word stays as it is when it is not a plain word (a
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
