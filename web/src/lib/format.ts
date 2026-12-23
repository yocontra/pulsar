import type {
	AgentRow,
	ReceiptState,
	Rollup,
	StopResult,
	Wake,
} from "../api/types.ts";

export function activityLine(
	agent: Pick<
		AgentRow,
		| "activity"
		| "branch"
		| "machine"
		| "needsYou"
		| "project"
		| "rollingSummary"
		| "state"
	>,
	withPlace = false,
): string {
	if (agent.state === "needs-you" && agent.needsYou?.detail)
		return agent.needsYou.detail;
	if (agent.rollingSummary) return agent.rollingSummary;
	if (agent.activity) return agent.activity;
	const place =
		withPlace && [agent.machine, agent.project].filter(Boolean).join(" · ");
	if (place) return place;
	if (agent.branch) return `On ${agent.branch}`;
	if (agent.project) return `In ${agent.project}`;
	return "Activity unavailable";
}

const nf = new Intl.NumberFormat();
export const num = (n: number) => nf.format(n);

const pr = new Intl.PluralRules("en");
export function noun(n: number, one: string, many = `${one}s`) {
	return pr.select(n) === "one" ? one : many;
}
export function plural(n: number, one: string, many = `${one}s`) {
	return `${num(n)} ${noun(n, one, many)}`;
}
export const needYou = (n: number) =>
	`${num(n)} ${n === 1 ? "needs" : "need"} you`;

export const sentence = (s: string) =>
	s ? s.charAt(0).toUpperCase() + s.slice(1) : s;

export const badgeCount = (n: number, max = 99) =>
	n > max ? `${max}+` : num(n);

export function ago(ts: number, now = Date.now()) {
	const s = Math.max(0, Math.round((now - ts) / 1000));
	if (s < 5) return "now";
	if (s < 60) return `${s}s ago`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m} min ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h} h ago`;
	const d = new Date(ts);
	const today = new Date(now);
	const days = Math.round(
		(new Date(today.toDateString()).getTime() -
			new Date(d.toDateString()).getTime()) /
			86_400_000,
	);
	if (days === 1) return "yesterday";
	if (days < 7) return d.toLocaleDateString([], { weekday: "short" });
	return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

const fullFmt = new Intl.DateTimeFormat([], {
	dateStyle: "medium",
	timeStyle: "short",
});
export function fullDate(ts: number | string | null | undefined) {
	if (ts == null || ts === "") return "";
	const t = typeof ts === "string" ? Date.parse(ts) : ts;
	return Number.isFinite(t) ? fullFmt.format(t) : "";
}

export function duration(ms: number) {
	if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m} min`;
	const h = Math.floor(m / 60);
	const rest = m % 60;
	return rest ? `${h} h ${rest} min` : `${h} h`;
}

export const since = (ts: number, now = Date.now()) => age(ts, now);

export function heldFor(ts: number | null | undefined, now = Date.now()) {
	return ts && now - ts >= 60_000 ? age(ts, now) : null;
}

export function stateLabel(
	word: string,
	ts: number | null | undefined,
	now = Date.now(),
) {
	const held = heldFor(ts, now);
	return held ? `${word} ${held}` : word;
}

export function age(ts: number, now = Date.now()) {
	const s = Math.max(0, Math.round((now - ts) / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.round(h / 24)}d`;
}

export function timer(since: number, now = Date.now()) {
	const s = Math.max(0, Math.floor((now - since) / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const ss = String(s % 60).padStart(2, "0");
	return h
		? `${h}:${String(m).padStart(2, "0")}:${ss}`
		: `${String(m).padStart(2, "0")}:${ss}`;
}

export function clock(ts: number) {
	return new Date(ts).toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
	});
}

const DAY_MS = 86_400_000;

/**
 * A clock time that is safe at any age: "5:44 AM" in the last day,
 * "Dec 3, 5:44 AM" when older, with the year when it is not this year.
 * Use this, not `clock()`, for any time that can be more than a day old.
 */
export function stamp(
	ts: number | string | null | undefined,
	now = Date.now(),
): string {
	if (ts == null || ts === "") return "";
	const t = typeof ts === "string" ? Date.parse(ts) : ts;
	if (!Number.isFinite(t)) return "";
	if (Math.abs(now - t) < DAY_MS) return clock(t);
	const d = new Date(t);
	const date = d.toLocaleDateString([], {
		month: "short",
		day: "numeric",
		...(d.getFullYear() === new Date(now).getFullYear()
			? {}
			: { year: "numeric" }),
	});
	return `${date}, ${clock(t)}`;
}

/**
 * The one time format for UI text. "relative" (default): `ago()` in the last
 * day ("4 min ago"), then `stamp()`. "short": `since()` for dense rows ("4m").
 * "clock": `stamp()`. Returns "" for a missing or invalid time.
 */
export function timeText(
	ts: number | string | null | undefined,
	style: "relative" | "short" | "clock" = "relative",
	now = Date.now(),
): string {
	if (ts == null || ts === "") return "";
	const t = typeof ts === "string" ? Date.parse(ts) : ts;
	if (!Number.isFinite(t)) return "";
	if (style === "clock") return stamp(t, now);
	if (style === "short") return age(t, now);
	return now - t < DAY_MS ? ago(t, now) : stamp(t, now);
}

export function shortModel(model: string | null) {
	if (!model) return "";
	const m = model.replace(/^claude-/, "");
	return m.replace(/-(\d+)-(\d+)$/, "-$1.$2");
}

export type Worst =
	| "needs-you"
	| "busy"
	| "idle"
	| "offline"
	| "unknown"
	| "empty";
export function worst(r: Rollup): Worst {
	if (r.agents === 0) return "empty";
	if (r.needsYou) return "needs-you";
	if (r.busy) return "busy";
	if (r.idle) return "idle";
	if (r.unknown) return "unknown";
	return "offline";
}

export const WAKE_LABEL: Record<Wake, string> = {
	wakes: "Wakes",
	"inbox-only": "Inbox",
	held: "Held",
	refuses: "Refuses",
	queued: "Queued",
};

export function wakeFor(a: Pick<AgentRow, "wake">, priority: string): Wake {
	return a.wake === "wakes" && priority === "fyi" ? "inbox-only" : a.wake;
}

export const RECEIPT_WORDS: Record<ReceiptState, string> = {
	queued: "Waiting",
	sent: "Handed over",
	delivered: "In its conversation",
	read: "Read",
	replied: "Replied",
	held: "Kept for later",
	refused: "Not accepted",
	failed: "Failed",
	acked: "Working on it",
	done: "Done",
	nacked: "Declined",
	unknown: "Delivery unknown",
	expired: "Expired",
	dead: "Gave up",
	withdrawn: "Withdrawn",
};

export function tagValue(tags: string[], key: string): string | null {
	const t = tags.find((t) => t.startsWith(`${key}:`));
	return t ? t.slice(key.length + 1) : null;
}

const NO_ROLLUP: Rollup = {
	agents: 0,
	needsYou: 0,
	busy: 0,
	idle: 0,
	offline: 0,
	lastActive: null,
};

export function rollupOf(n: { rollup: Rollup | null }): Rollup {
	return n.rollup ?? NO_ROLLUP;
}

export function wakeTotals(rows: { wake: Wake }[]): Record<Wake, number> {
	const t: Record<Wake, number> = {
		wakes: 0,
		"inbox-only": 0,
		held: 0,
		refuses: 0,
		queued: 0,
	};
	for (const r of rows) t[r.wake]++;
	return t;
}

export const STATUS_LABEL: Record<AgentRow["state"], string> = {
	"needs-you": "Needs you",
	unknown: "Status unknown",
	busy: "Working",
	idle: "Idle",
	offline: "Offline",
};

export function stopResultText(name: string, outcome: StopResult) {
	switch (outcome.result) {
		case "pending":
			return outcome.detail
				? `${name}: ${outcome.detail}`
				: `Stop requested for ${name}’s current turn`;
		case "interrupted":
			return `Stopped ${name}'s turn`;
		case "not-running":
			return `${name} wasn't running a turn`;
		case "unsupported":
			return `Couldn't stop ${name}${outcome.detail ? `: ${outcome.detail}` : ""}`;
	}
}

export function slugify(
	raw: string,
	opts?: { maxLen?: number; allowUnderscore?: boolean },
): string {
	const re = opts?.allowUnderscore ? /[^a-z0-9_-]+/g : /[^a-z0-9]+/g;
	return raw
		.toLowerCase()
		.replace(re, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, opts?.maxLen ?? 48)
		.replace(/-+$/, "");
}
