/** Token usage parser per session line; `input` excludes cached tokens. */

import type { LimitState } from "../http/wire.ts";
import { parseJsonSafe } from "../util.ts";
import { LIMIT_MARKERS, limitsOf } from "./limits.ts";
import { hasHaikuContextTier } from "./prices.ts";
import { type Json, obj, str, time } from "./shared.ts";

export interface UsageRecord {
	sessionId?: string;
	t: number;
	model: string;
	input: number;
	inputUnspecified?: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	cacheWriteUnspecified?: number;
	output: number;
	longRequests?: UsageRecord[];
	claudeSession?: string;
	claudeAdjustment?: {
		sessionId?: string;
		executor: UsageRecord;
		advisors: UsageRecord[];
	};
	dedupeId?: string;
	account?: string;
	provider?: string;
}

export interface FileState {
	cwd?: string;
	model?: string;
	provider?: string;
	total?: CodexTotals;
	context?: { used: number; window: number | null };
	claudeIterations?: true;
	claudeContextReplay?: boolean;
	claudeReplayUntil?: number;
	fileId?: string;
	kimiStep?: string;
	kimiUsage?: UsageRecord;
}

export type UsageHarness =
	typeof import("../harnesses/catalog.ts").usageHarnesses[number];

const num = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

/** Cheap substring checks, so most lines (tool output, text) skip JSON.parse. */
const WANTED: Record<UsageHarness, string[]> = {
	claude: ['"usage"'],
	codex: ['"token_count"', '"turn_context"', '"session_meta"'],
	pi: ['"usage"', '"session"', '"model_change"'],
	omp: ['"usage"', '"session"', '"model_change"'],
};

/**
 * The usage in one line, or null; updates `state`. Plan limit readings in
 * the line (src/usage/limits.ts) go to `onLimit`.
 */
export function parseLine(
	harness: UsageHarness,
	line: string,
	state: FileState,
	onLimit?: (s: LimitState) => void,
): UsageRecord | null {
	const limit =
		onLimit !== undefined &&
		LIMIT_MARKERS[harness].some((m) => line.includes(m));
	if (!limit && !WANTED[harness].some((w) => line.includes(w))) return null;
	const d = obj(parseJsonSafe(line));
	if (!d) return null;
	if (limit) for (const s of limitsOf(harness, d)) onLimit(s);
	return harness === "claude"
		? claudeLine(d, state)
		: harness === "codex"
			? codexLine(d, state)
			: piLine(d, state);
}

const empty = (r: UsageRecord) =>
	r.input + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h + r.output === 0;

const CLAUDE_KEYS = [
	"input",
	"cacheRead",
	"cacheWrite5m",
	"cacheWrite1h",
	"output",
] as const;

function claudeCounts(u: Json, t: number, model: string): UsageRecord {
	const split = obj(u.cache_creation);
	return {
		t,
		model,
		input: num(u.input_tokens),
		cacheRead: num(u.cache_read_input_tokens),
		cacheWrite5m: split
			? num(split.ephemeral_5m_input_tokens)
			: num(u.cache_creation_input_tokens),
		cacheWrite1h: num(split?.ephemeral_1h_input_tokens),
		output: num(u.output_tokens),
	};
}

const inputContext = (r: UsageRecord) =>
	r.input + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;

/**
 * Claude Code: an assistant line's `message.usage`. `input_tokens` excludes
 * the cache; `cache_creation` splits writes by lifetime when present.
 */
function claudeLine(d: Json, state: FileState): UsageRecord | null {
	const cwd = str(d.cwd);
	if (cwd) state.cwd = cwd;
	const m = obj(d.message);
	const u = obj(m?.usage);
	if (!m || !u || m.role !== "assistant") return null;
	const model = str(m.model);
	// Claude Code's own placeholder replies (errors, interrupts) cost nothing.
	if (!model || model === "<synthetic>") return null;
	const t = time(d.timestamp);
	if (t === null) return null;
	const r = claudeCounts(u, t, model);
	const id = str(m.id);
	if (id) r.dedupeId = id;
	const sessionId = str(d.sessionId) ?? undefined;
	r.claudeSession = sessionId;
	r.claudeAdjustment = claudeIterations(u, r);
	if (!Array.isArray(u.iterations) || !u.iterations.length) {
		if (longClaudeRequest(r, u)) r.longRequests = [{ ...r }];
	}
	if (r.claudeAdjustment) r.claudeAdjustment.sessionId = sessionId;
	const adjustment = r.claudeAdjustment?.executor;
	state.model = model;
	state.context = {
		used: inputContext(r) + (adjustment ? inputContext(adjustment) : 0),
		window: null,
	};
	return empty(r) && !r.claudeAdjustment ? null : r;
}

function longClaudeRequest(row: UsageRecord, used: Json): boolean {
	const written = num(used.cache_creation_input_tokens);
	return (
		hasHaikuContextTier(row.model) &&
		row.input + row.cacheRead + written > 100_000 &&
		row.cacheWrite5m + row.cacheWrite1h === written
	);
}

/** Only replace the top-level counts when a complete iteration ledger agrees. */
function claudeIterations(
	u: Json,
	base: UsageRecord,
): UsageRecord["claudeAdjustment"] {
	if (!Array.isArray(u.iterations) || !u.iterations.length) return;
	const { t, model } = base;
	const executor = claudeCounts({}, t, model);
	const all = claudeCounts({}, t, model);
	const advisors: UsageRecord[] = [];
	const longRequests: UsageRecord[] = [];
	let hasExecutor = false;
	for (const raw of u.iterations) {
		const used = obj(raw);
		if (!used) return;
		const advisor = used.type === "advisor_message";
		if (!advisor && used.type !== "message" && used.type !== "compaction")
			return;
		const name = advisor ? str(used.model) : model;
		if (!name) return;
		const row = claudeCounts(used, t, name);
		if (
			typeof used.cache_creation_input_tokens === "number" &&
			row.cacheWrite5m + row.cacheWrite1h !== used.cache_creation_input_tokens
		)
			return;
		for (const key of CLAUDE_KEYS) {
			all[key] += row[key];
			if (!advisor) executor[key] += row[key];
		}
		if (longClaudeRequest(row, used)) longRequests.push(row);
		if (!advisor) hasExecutor = true;
		if (advisor && !empty(row)) advisors.push(row);
	}
	const agrees = (row: UsageRecord) =>
		row.input === base.input &&
		row.cacheRead === base.cacheRead &&
		row.output === base.output &&
		row.cacheWrite5m + row.cacheWrite1h === num(u.cache_creation_input_tokens);
	// Claude's API ordinarily reports the executor aggregate. A full
	// aggregate can also be split when it reconciles with the exact ledger.
	if (!hasExecutor || !(agrees(executor) || agrees(all))) return;
	if (longRequests.length) base.longRequests = longRequests;
	const delta = { ...executor };
	for (const key of CLAUDE_KEYS) delta[key] -= base[key];
	if (CLAUDE_KEYS.every((key) => delta[key] === 0) && !advisors.length) return;
	return { executor: delta, advisors };
}

interface CodexTotals {
	input: number;
	cached: number;
	write: number;
	output: number;
}

function codexTotals(u: Json | null): CodexTotals | null {
	if (!u) return null;
	return {
		input: num(u.input_tokens),
		cached: num(u.cached_input_tokens),
		write: num(u.cache_write_input_tokens),
		output: num(u.output_tokens),
	};
}

/**
 * Codex: `token_count` events carry cumulative totals and the last turn's
 * usage. The difference from the previous totals is what this event adds
 * (Codex repeats events with unchanged totals); when the totals go down
 * (a new thread in the same file) the last turn's usage counts instead.
 * Codex's `input_tokens` includes the cached part.
 */
function codexLine(d: Json, state: FileState): UsageRecord | null {
	const p = obj(d.payload);
	if (!p) return null;
	if (d.type === "session_meta" || d.type === "turn_context") {
		const cwd = str(p.cwd);
		if (cwd) state.cwd = cwd;
		const model = str(p.model);
		if (model) state.model = model;
		const provider = str(p.model_provider);
		if (provider) state.provider = provider;
		return null;
	}
	if (d.type !== "event_msg" || p.type !== "token_count") return null;
	const info = obj(p.info);
	const total = codexTotals(obj(info?.total_token_usage));
	if (!info || !total) return null;
	const prev = state.total;
	const add =
		prev &&
		total.input >= prev.input &&
		total.cached >= prev.cached &&
		total.write >= prev.write &&
		total.output >= prev.output
			? {
					input: total.input - prev.input,
					cached: total.cached - prev.cached,
					write: total.write - prev.write,
					output: total.output - prev.output,
				}
			: prev
				? codexTotals(obj(info.last_token_usage))
				: total;
	state.total = total;
	const last = obj(info.last_token_usage);
	if (last)
		state.context = {
			used: num(last.input_tokens) + num(last.output_tokens),
			window: num(info.model_context_window) || null,
		};
	const t = time(d.timestamp);
	if (!add || t === null) return null;
	const r: UsageRecord = {
		t,
		model: state.model ?? "unknown",
		input: Math.max(0, add.input - add.cached),
		cacheRead: add.cached,
		cacheWrite5m: add.write,
		cacheWrite1h: 0,
		output: add.output,
	};
	if (state.provider) r.provider = state.provider;
	return empty(r) ? null : r;
}

/**
 * pi and omp: a `session` header names the folder; each assistant
 * `message` line has `usage` with input, cache reads and writes, output.
 */
function piLine(d: Json, state: FileState): UsageRecord | null {
	if (d.type === "model_change") {
		const qualified = str(d.model);
		const slash = qualified?.indexOf("/") ?? -1;
		state.model =
			str(d.modelId) ??
			(slash > 0 ? qualified!.slice(slash + 1) : qualified) ??
			undefined;
		state.provider =
			str(d.provider) ?? (slash > 0 ? qualified!.slice(0, slash) : undefined);
		return null;
	}
	if (d.type === "session") {
		const cwd = str(d.cwd);
		if (cwd) state.cwd = cwd;
		return null;
	}
	if (d.type !== "message") return null;
	const m = obj(d.message);
	const u = obj(m?.usage);
	if (!m || !u || m.role !== "assistant") return null;
	const t = time(d.timestamp) ?? time(m.timestamp);
	if (t === null) return null;
	const model = str(m.model) ?? state.model ?? "unknown";
	const write = num(u.cacheWrite);
	const w1h = Math.min(write, num(u.cacheWrite1h));
	const r: UsageRecord = {
		t,
		model,
		input: num(u.input),
		cacheRead: num(u.cacheRead),
		cacheWrite5m: write - w1h,
		cacheWrite1h: w1h,
		output: num(u.output),
	};
	const id = str(m.responseId);
	if (id) r.dedupeId = id;
	const provider =
		str(m.provider) ?? (model === state.model ? state.provider : undefined);
	state.provider = provider;
	if (provider) {
		r.account = provider;
		r.provider = provider;
	}
	state.model = model;
	state.context = { used: r.input + r.cacheRead + write, window: null };
	return empty(r) ? null : r;
}
