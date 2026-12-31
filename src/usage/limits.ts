import type { LimitSettings, LimitState, LimitWarning } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { UsageHarness } from "./parse.ts";
import { fin, type Json, metaJson, obj, str, time } from "./shared.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const LIMIT_MARKERS: Record<UsageHarness, string[]> = {
	claude: ['"usage_limit_reached"', '"quotaLimits"'],
	codex: ['"rate_limits"'],
	pi: ['"errorStatus":429'],
	omp: ['"errorStatus":429'],
};

const clampPct = (v: number) => Math.max(0, Math.min(100, v));

export function windowLabel(minutes: number | null) {
	if (!minutes) return "Usage";
	if (minutes === 7 * 24 * 60) return "Weekly";
	if (minutes === 24 * 60) return "Daily";
	if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day`;
	if (minutes % 60 === 0) return `${minutes / 60}-hour`;
	return `${minutes}-minute`;
}

export function claudeWindow(type: string) {
	for (const [k, minutes] of [
		["five_hour", 300],
		["seven_day", 7 * 24 * 60],
	] as const) {
		if (type === k) return { minutes, label: windowLabel(minutes) };
		if (type.startsWith(`${k}_`))
			return {
				minutes,
				label: `${windowLabel(minutes)} (${type.slice(k.length + 1).replace(/_/g, " ")})`,
			};
	}
	return { minutes: null, label: type.replace(/_/g, " ") || "Usage" };
}

export function limitsOf(
	harness: UsageHarness,
	d: Json,
	line?: string,
): LimitState[] {
	if (
		line !== undefined &&
		!LIMIT_MARKERS[harness].some((m) => line.includes(m))
	)
		return [];
	return harness === "codex"
		? codexLimits(d)
		: harness === "claude"
			? claudeLimit(d)
			: piLimit(harness, d);
}

function codexLimits(d: Json): LimitState[] {
	const p = obj(d.payload);
	const rl = obj(p?.rate_limits);
	const at = time(d.timestamp);
	if (p?.type !== "token_count" || !rl || at === null) return [];
	const account = str(rl.limit_id) ?? "codex";
	const plan = str(rl.plan_type);
	const reachedType = str(rl.rate_limit_reached_type);
	const out: LimitState[] = [];
	for (const slot of ["primary", "secondary"] as const) {
		const w = obj(rl[slot]);
		const used = fin(w?.used_percent);
		if (!w || used === null) continue;
		const minutes = fin(w.window_minutes);
		const resetsAt = fin(w.resets_at);
		const resetsIn = fin(w.resets_in_seconds);
		const pct = clampPct(used);
		out.push({
			harness: "codex",
			account,
			window: minutes ? `m${Math.round(minutes)}` : slot,
			label: windowLabel(minutes ? Math.round(minutes) : null),
			usedPercent: pct,
			reached: pct >= 100,
			resetsAt:
				resetsAt !== null
					? resetsAt * 1000
					: resetsIn !== null
						? at + resetsIn * 1000
						: null,
			at,
			plan,
		});
	}
	if (reachedType && out.length) {
		const top = out.reduce((a, b) =>
			(b.usedPercent ?? 0) > (a.usedPercent ?? 0) ? b : a,
		);
		top.reached = true;
		top.usedPercent = 100;
	}
	return out;
}

function claudeLimit(d: Json): LimitState[] {
	const q =
		obj(d.quotaLimits) ?? obj(obj(d.apiErrorParams)?.rate_limit_info) ?? null;
	const at = time(d.timestamp);
	if (
		at === null ||
		!(d.apiError === "usage_limit_reached" || q?.status === "rejected")
	)
		return [];
	const type = str(q?.rateLimitType) ?? "";
	const resets = fin(q?.resetsAt);
	return [
		{
			harness: "claude",
			account: "",
			window: type || "usage",
			label: claudeWindow(type).label,
			usedPercent: 100,
			reached: true,
			resetsAt: resets !== null ? resets * 1000 : null,
			at,
			plan: null,
		},
	];
}

function piLimit(harness: UsageHarness, d: Json): LimitState[] {
	if (d.type !== "message") return [];
	const m = obj(d.message);
	if (m?.role !== "assistant" || m.errorStatus !== 429) return [];
	const msg = str(m.errorMessage) ?? "";
	if (!/usage limit/i.test(msg)) return [];
	const at = time(m.completedAt) ?? time(d.timestamp) ?? time(m.timestamp);
	if (at === null) return [];
	const retry = /retry-after-ms=(\d+)/.exec(msg);
	const period = /\((daily|weekly|monthly|hourly)\b/i.exec(msg)?.[1];
	const window = period ? period.toLowerCase() : "usage";
	return [
		{
			harness,
			account: str(m.provider) ?? "",
			window,
			label: period ? period[0]!.toUpperCase() + window.slice(1) : "Usage",
			usedPercent: 100,
			reached: true,
			resetsAt: retry ? at + Number(retry[1]) : null,
			at,
			plan: null,
		},
	];
}

export const limitKey = (
	s: Pick<LimitState, "harness" | "account" | "window">,
) => `${s.harness}\0${s.account}\0${s.window}`;

export function mergeLimits(
	into: Map<string, LimitState>,
	states: Iterable<LimitState>,
) {
	for (const s of states) {
		const k = limitKey(s);
		const prev = into.get(k);
		if (!prev || s.at >= prev.at) into.set(k, s);
	}
}

const NO_RESET_MS = DAY;
const WARN_RECENT_MS = 6 * HOUR;
const freshness = (s: LimitState) =>
	s.harness === "claude" && (s.cached || !s.reached) ? HOUR : WARN_RECENT_MS;

const SAME_WINDOW_MS = 30 * MIN;

//@ verify
//@ ensures s.resetsAt !== null && s.resetsAt <= now ==> !\result
export const current = (s: LimitState, now: number) =>
	s.resetsAt !== null ? s.resetsAt > now : now - s.at < NO_RESET_MS;

export function cleanLimits(v: unknown): LimitState[] {
	if (!Array.isArray(v)) return [];
	const text = (x: unknown, max: number) => String(x ?? "").slice(0, max);
	const out: LimitState[] = [];
	for (const r of v.slice(0, 50)) {
		const o = obj(r);
		const at = fin(o?.at);
		if (!o || at === null) continue;
		const used = fin(o.usedPercent);
		out.push({
			harness: text(o.harness, 40),
			account: text(o.account, 80),
			window: text(o.window, 60),
			label: text(o.label, 60),
			usedPercent: used === null ? null : clampPct(used),
			reached: o.reached === true,
			...(o.cached === true && { cached: true as const }),
			resetsAt: fin(o.resetsAt),
			at,
			plan: typeof o.plan === "string" ? text(o.plan, 40) : null,
		});
	}
	return out;
}

const STATE_KEY = "usage.limits";
const SETTINGS_KEY = "usage.limitSettings";
const WARNED_KEY = "usage.limitWarned";
const ANSWERED_KEY = "usage.limitAnswered";

export const DEFAULT_LIMIT_SETTINGS: LimitSettings = {
	enabled: true,
	thresholds: [80, 95],
};

interface Warned {
	base: string;
	resetsAt: number | null;
	level: number;
	at: number;
}

export const answeredKey = (harness: string, account: string) =>
	`${harness}\0${account}`;

export function saveLimits(
	store: Store,
	states: Iterable<LimitState>,
	answered: Map<string, number> = new Map(),
): boolean {
	const all = new Map<string, LimitState>();
	mergeLimits(all, readStates(store));
	let changed = false;
	for (const s of states) {
		const prev = all.get(limitKey(s));
		if (prev && s.at < prev.at) continue;
		if (prev && JSON.stringify(prev) === JSON.stringify(s)) continue;
		all.set(limitKey(s), s);
		changed = true;
	}
	if (changed) store.metaSet(STATE_KEY, JSON.stringify([...all.values()]));
	if (!answered.size) return changed;
	const ok = readAnswered(store);
	let moved = false;
	for (const [k, t] of answered) {
		if (t > (ok[k] ?? 0)) {
			ok[k] = t;
			moved = true;
		}
	}
	if (moved) store.metaSet(ANSWERED_KEY, JSON.stringify(ok));
	return changed || moved;
}

function readAnswered(store: Store): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [k, t] of Object.entries(
		obj(metaJson<unknown>(store, ANSWERED_KEY, null)) ?? {},
	))
		if (typeof t === "number" && Number.isFinite(t)) out[k] = t;
	return out;
}

const readStates = (store: Store) =>
	cleanLimits(metaJson<unknown>(store, STATE_KEY, []));

export function limitMatchesModel(
	limit: LimitState,
	model: string | null | undefined,
): boolean {
	if (!model) return true;
	const m = model.toLowerCase();
	if (limit.harness === "antigravity") {
		const family =
			m.includes("gemini") || m.includes("orchestrator")
				? "gemini"
				: m.includes("claude") ||
						m.includes("opus") ||
						m.includes("sonnet") ||
						m.includes("haiku") ||
						m.includes("fable")
					? "claude"
					: m.includes("gpt") ||
							m.includes("openai") ||
							m.includes("codex") ||
							/(?:^|[-_/\s])o[134](?:$|[-_/\s.])/.test(m)
						? "gpt"
						: null;
		if (!family) return true;
		const acc = limit.account.toLowerCase();
		const win = limit.window.toLowerCase();
		const plan = (limit.plan ?? "").toLowerCase();
		const hasGemini =
			acc === "gemini" || win.startsWith("gemini-") || plan.includes("gemini");
		const hasClaude =
			acc.includes("claude") ||
			plan.includes("claude") ||
			acc.includes("opus") ||
			plan.includes("opus") ||
			acc.includes("sonnet") ||
			plan.includes("sonnet");
		const hasGpt =
			acc.includes("gpt") ||
			plan.includes("gpt") ||
			acc.includes("openai") ||
			plan.includes("openai");
		const is3p = win.startsWith("3p-") || hasClaude || hasGpt;
		if (hasGemini && !is3p) return family === "gemini";
		if (is3p && !hasGemini) {
			if (hasClaude && !hasGpt) {
				if (
					(plan.includes("opus") ||
						acc.includes("opus") ||
						win.includes("opus")) &&
					!plan.includes("sonnet") &&
					!acc.includes("sonnet") &&
					!win.includes("sonnet")
				)
					return m.includes("opus");
				return family === "claude";
			}
			if (hasGpt && !hasClaude) return family === "gpt";
			return family === "claude" || family === "gpt";
		}
		return true;
	}
	if (limit.harness === "claude") {
		const win = limit.window.toLowerCase();
		if (win.endsWith("_opus"))
			return (
				m.includes("opus") ||
				(!m.includes("sonnet") && !m.includes("haiku") && !m.includes("fable"))
			);
		if (win.endsWith("_sonnet"))
			return (
				m.includes("sonnet") ||
				(!m.includes("opus") && !m.includes("haiku") && !m.includes("fable"))
			);
		if (win.endsWith("_haiku"))
			return (
				m.includes("haiku") ||
				(!m.includes("opus") && !m.includes("sonnet") && !m.includes("fable"))
			);
	}
	return true;
}

export class Limits {
	private readonly store: Store;
	constructor(store: Store) {
		this.store = store;
	}

	local(now = Date.now()): LimitState[] {
		const ok = readAnswered(this.store);
		return readStates(this.store)
			.filter(
				(s) =>
					current(s, now) &&
					!(
						s.reached &&
						s.harness !== "codex" &&
						(ok[answeredKey(s.harness, s.account)] ?? 0) > s.at
					),
			)
			.sort((a, b) => b.at - a.at);
	}

	forHarness(
		harness: string,
		now = Date.now(),
		model?: string | null,
	): LimitState[] {
		return this.local(now).filter(
			(s) =>
				s.harness === harness &&
				((s.reached && !s.cached) || now - s.at <= freshness(s)) &&
				limitMatchesModel(s, model),
		);
	}

	settings(): LimitSettings {
		const v = obj(metaJson<unknown>(this.store, SETTINGS_KEY, null));
		return !v
			? DEFAULT_LIMIT_SETTINGS
			: {
					enabled: v.enabled !== false,
					thresholds:
						cleanThresholds(v.thresholds) ?? DEFAULT_LIMIT_SETTINGS.thresholds,
				};
	}

	setSettings(change: Partial<LimitSettings>): LimitSettings {
		const next = { ...this.settings() };
		if (change.enabled !== undefined) next.enabled = change.enabled === true;
		if (change.thresholds !== undefined) {
			const t = cleanThresholds(change.thresholds);
			if (!t)
				throw new RpcError(
					"bad_request",
					"thresholds: 1 to 3 whole percents from 1 to 99",
				);
			next.thresholds = t;
		}
		this.store.metaSet(SETTINGS_KEY, JSON.stringify(next));
		return next;
	}

	private warned(): Warned[] {
		const v = metaJson<unknown>(this.store, WARNED_KEY, []);
		return Array.isArray(v) ? (v as Warned[]) : [];
	}

	check(states: LimitState[], now = Date.now()): LimitWarning[] {
		const settings = this.settings();
		const saved = this.warned();
		const warned = saved.filter((w) =>
			w.resetsAt !== null ? w.resetsAt > now : now - w.at < NO_RESET_MS,
		);
		const out: LimitWarning[] = [];
		if (settings.enabled)
			for (const s of [...states].sort((a, b) => b.at - a.at)) {
				if (!current(s, now) || now - s.at > freshness(s)) continue;
				const level = s.reached
					? 101
					: Math.max(
							0,
							...settings.thresholds.filter((t) => (s.usedPercent ?? 0) >= t),
						);
				if (level === 0) continue;
				const base = limitKey(s);
				const w = warned.find(
					(x) =>
						x.base === base &&
						(x.resetsAt === null || s.resetsAt === null
							? x.resetsAt === s.resetsAt && now - x.at < NO_RESET_MS
							: Math.abs(x.resetsAt - s.resetsAt) < SAME_WINDOW_MS),
				);
				if (w && w.level >= level) continue;
				if (w) {
					w.level = level;
					w.at = now;
				} else warned.push({ base, resetsAt: s.resetsAt, level, at: now });
				out.push({
					harness: s.harness,
					label: s.label,
					level: s.reached ? 100 : level,
					reached: s.reached,
					usedPercent: s.usedPercent,
					resetsAt: s.resetsAt,
				});
			}
		if (out.length || warned.length !== saved.length)
			this.store.metaSet(WARNED_KEY, JSON.stringify(warned.slice(-200)));
		return out;
	}
}

function cleanThresholds(v: unknown): number[] | null {
	return Array.isArray(v) &&
		v.length >= 1 &&
		v.length <= 3 &&
		v.every(
			(x) => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 99,
		)
		? [...new Set(v)].sort((a, b) => a - b)
		: null;
}
