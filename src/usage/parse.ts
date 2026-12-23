import type { LimitState } from "../http/wire.ts";
import { parseJsonSafe } from "../util.ts";
import { LIMIT_MARKERS, limitsOf } from "./limits.ts";
import { hasHaikuContextTier } from "./prices.ts";
import { type Json, obj, str, time } from "./shared.ts";

export interface UsageRecord {
	piAuxiliary?: true;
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
	piAuxiliary?: true;
	piReplayUntil?: number;
	claudeContextReplay?: boolean;
	claudeReplayUntil?: number;
	fileId?: string;
	kimiStep?: string;
	kimiUsage?: UsageRecord;
}

export type UsageHarness =
	typeof import("../harness-catalog/catalog.ts").usageHarnesses[number];

const num = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

const WANTED: Record<UsageHarness, string[]> = {
	claude: ['"usage"'],
	codex: ['"token_count"', '"turn_context"', '"session_meta"'],
	pi: ['"usage"', '"session"', '"model_change"'],
	omp: ['"usage"', '"session"', '"model_change"'],
};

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

function claudeLine(d: Json, state: FileState): UsageRecord | null {
	const cwd = str(d.cwd);
	if (cwd) state.cwd = cwd;
	const m = obj(d.message);
	const u = obj(m?.usage);
	if (!m || !u || m.role !== "assistant") return null;
	const model = str(m.model);
	if (!model || model === "<synthetic>") return null;
	const t = time(d.timestamp);
	if (t === null) return null;
	const r = claudeCounts(u, t, model);
	const id = str(m.id);
	if (id) r.dedupeId = id;
	const sessionId = str(d.sessionId) ?? undefined;
	r.claudeSession = sessionId;
	r.claudeAdjustment = claudeIterations(u, r);
	if (
		(!Array.isArray(u.iterations) || !u.iterations.length) &&
		longClaudeRequest(r, u)
	)
		r.longRequests = [{ ...r }];
	if (r.claudeAdjustment) r.claudeAdjustment.sessionId = sessionId;
	const adj = r.claudeAdjustment?.executor;
	state.model = model;
	state.context = {
		used: inputContext(r) + (adj ? inputContext(adj) : 0),
		window: null,
	};
	return empty(r) && !r.claudeAdjustment ? null : r;
}

function longClaudeRequest(row: UsageRecord, used: Json) {
	const written = num(used.cache_creation_input_tokens);
	return (
		hasHaikuContextTier(row.model) &&
		row.input + row.cacheRead + written > 100_000 &&
		row.cacheWrite5m + row.cacheWrite1h === written
	);
}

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
	if (!hasExecutor || !(agrees(executor) || agrees(all))) return;
	if (longRequests.length) base.longRequests = longRequests;
	const delta = { ...executor };
	for (const key of CLAUDE_KEYS) delta[key] -= base[key];
	if (CLAUDE_KEYS.every((key) => delta[key] === 0) && !advisors.length) return;
	return { executor: delta, advisors };
}

type CodexTotals = {
	input: number;
	cached: number;
	write: number;
	output: number;
};

const codexTotals = (u: Json | null): CodexTotals | null =>
	u
		? {
				input: num(u.input_tokens),
				cached: num(u.cached_input_tokens),
				write: num(u.cache_write_input_tokens),
				output: num(u.output_tokens),
			}
		: null;

function codexLine(d: Json, state: FileState): UsageRecord | null {
	const p = obj(d.payload);
	if (!p) return null;
	if (d.type === "session_meta" || d.type === "turn_context") {
		state.cwd = str(p.cwd) ?? state.cwd;
		state.model = str(p.model) ?? state.model;
		state.provider = str(p.model_provider) ?? state.provider;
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
		...(state.provider && { provider: state.provider }),
	};
	return empty(r) ? null : r;
}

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
		state.cwd = str(d.cwd) ?? state.cwd;
		return null;
	}
	const m = d.type === "message" ? obj(d.message) : d;
	const u = obj(m?.usage);
	if (!m || !u) return null;
	const assistant = d.type === "message" && m.role === "assistant";
	if (
		!assistant &&
		!(d.type === "message" && m.role === "toolResult") &&
		d.type !== "usage" &&
		d.type !== "model_usage" &&
		d.type !== "compaction" &&
		d.type !== "branch_summary"
	)
		return null;
	const t = time(d.timestamp) ?? time(m.timestamp);
	if (t === null) return null;
	const model =
		str(m.responseModel) ??
		str(m.model) ??
		(assistant ? (state.model ?? "unknown") : "Tools/summaries");
	const write = num(u.cacheWrite);
	const w1h = Math.min(write, num(u.cacheWrite1h));
	const id =
		str(m.responseId) ?? (str(d.id) ? JSON.stringify([d.id, t]) : null);
	const provider =
		str(m.provider) ?? (model === state.model ? state.provider : undefined);
	if (assistant) {
		state.provider = provider;
		state.model = model;
	}
	const r: UsageRecord = {
		t,
		model,
		...(!assistant && { piAuxiliary: true as const }),
		input: num(u.input),
		cacheRead: num(u.cacheRead),
		cacheWrite5m: write - w1h,
		cacheWrite1h: w1h,
		output: num(u.output),
		...(id && { dedupeId: id }),
		...(provider && { account: provider, provider }),
	};
	if (assistant && !empty(r))
		state.context = { used: r.input + r.cacheRead + write, window: null };
	return empty(r) ? null : r;
}
