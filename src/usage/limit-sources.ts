/**
 * Plan limit readings that are not in session files (src/usage/limits.ts
 * reads those). Both are local reads; Pulsar makes no network call for them.
 *
 * - Claude Code keeps its last `/usage` answer in `.claude.json`
 *   (`cachedUsageUtilization`: `fetchedAtMs`, and per window a
 *   `utilization` percent and `resets_at`). Claude Code refreshes it only
 *   when the operator opens `/usage`, so a reading can be days old: it keeps
 *   `fetchedAtMs` as its time. Only the plan's name (`planDisplayName`) is
 *   kept from the account; never its id, email or organization.
 * - OpenCode 2 writes an OpenCode Go hard stop as an assistant message in
 *   its database (`session_message`): `error.type` "provider.go-limit",
 *   `retryAfterMs` until the reset, and the window ("rolling", "weekly",
 *   "monthly") in the message. The message text is never kept. A later
 *   assistant answer from the same provider without an error ends it.
 * - OpenCode Go percentages, with the operator's consent: while OpenCode's
 *   shared server runs, the scanner asks it (on this machine) for
 *   `GET /api/experimental/usage/limits`, at most every 5 minutes. OpenCode
 *   answers by asking opencode.ai with its own credential; Pulsar never
 *   reads that credential. Only `go.{rolling,weekly,monthly}` is kept
 *   (`percent`, `limited`, `resetsAt`); the workspace's name and id are not.
 */

import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { exec } from "../exec.ts";
import {
	opencodeRequest,
	opencodeServiceRunning,
} from "../harnesses/opencode-api.ts";
import type { LimitState } from "../http/wire.ts";
import { freshProcessSnapshot } from "../processes.ts";
import { which } from "../setup/files.ts";
import { answeredKey, claudeWindow } from "./limits.ts";

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const fin = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

function time(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v !== "string") return null;
	const t = Date.parse(v);
	return Number.isFinite(t) ? t : null;
}

/** Claude Code's global state file (`$CLAUDE_CONFIG_DIR/.claude.json` when set). */
export function claudeStatePath(): string {
	const dir = process.env.CLAUDE_CONFIG_DIR;
	return dir ? join(dir, ".claude.json") : join(homedir(), ".claude.json");
}

export { opencodeDbPath } from "../harnesses/opencode-transcript.ts";

/**
 * The windows Claude Code's `/usage` names (the other keys in its answer
 * are internal names, not limits to show).
 */
const CLAUDE_WINDOWS = [
	"five_hour",
	"seven_day",
	"seven_day_opus",
	"seven_day_sonnet",
] as const;

/**
 * The readings in Claude Code's state file (parsed). Same `account` and
 * `window` as a hard stop in a session file, so the newer of the two shows.
 */
export function claudeCachedLimits(state: unknown): LimitState[] {
	const s = obj(state);
	const cache = obj(s?.cachedUsageUtilization);
	const u = obj(cache?.utilization);
	const at = fin(cache?.fetchedAtMs);
	if (!u || at === null) return [];
	const planName = str(obj(s?.oauthAccount)?.planDisplayName);
	const plan = planName ? planName.slice(0, 40) : null;
	const out: LimitState[] = [];
	for (const key of CLAUDE_WINDOWS) {
		const w = obj(u[key]);
		const used = fin(w?.utilization);
		if (!w || used === null) continue;
		const pct = Math.max(0, Math.min(100, used));
		out.push({
			harness: "claude",
			account: "",
			window: key,
			label: claudeWindow(key).label,
			usedPercent: pct,
			reached: pct >= 100,
			cached: true,
			resetsAt: time(w.resets_at),
			at,
			plan,
		});
	}
	return out;
}

/** Reads Claude Code's state file when it changed since `seen` (mtime). */
export async function readClaudeCached(
	path: string,
	seen: number | null,
): Promise<{ mtime: number; limits: LimitState[] } | null> {
	try {
		const st = await stat(path);
		const mtime = st.mtimeMs;
		if (!st.isFile() || mtime === seen) return null;
		// Large configs are not Claude Code's (it is a few hundred KB).
		if (st.size > 32 << 20) return { mtime, limits: [] };
		const text = await readFile(path, "utf8");
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(text);
		} catch {
			// Mid-write: read again on the next scan.
			return null;
		}
		return { mtime, limits: claudeCachedLimits(parsed) };
	} catch {
		return null;
	}
}

/** One OpenCode assistant message, as the queries below select it. */
export interface OpencodeRow {
	t: number;
	provider: string | null;
	errorType: string | null;
	retryAfterMs: number | null;
	message: string | null;
}

const GO_WINDOWS: Record<string, string> = {
	rolling: "Rolling",
	weekly: "Weekly",
	monthly: "Monthly",
};

/** An OpenCode Go hard stop, or null for any other message. */
export function opencodeLimit(r: OpencodeRow): LimitState | null {
	if (r.errorType !== "provider.go-limit") return null;
	const period = /\b(rolling|weekly|monthly)\b/i
		.exec(r.message ?? "")?.[1]
		?.toLowerCase();
	const retry = r.retryAfterMs !== null && r.retryAfterMs > 0;
	return {
		harness: "opencode",
		account: (r.provider ?? "opencode-go").slice(0, 80),
		window: period ?? "usage",
		label: period ? GO_WINDOWS[period]! : "Usage",
		usedPercent: 100,
		reached: true,
		resetsAt: retry ? r.t + r.retryAfterMs! : null,
		at: r.t,
		plan: null,
	};
}

/**
 * OpenCode Go's meters from its server's `usage/limits` answer (the `data`
 * part). Same `account` and `window` as a hard stop, so the newer shows.
 */
export function opencodeGoLimits(data: unknown, at: number): LimitState[] {
	const go = obj(obj(data)?.go);
	if (!go) return [];
	const out: LimitState[] = [];
	for (const [window, label] of Object.entries(GO_WINDOWS)) {
		const m = obj(go[window]);
		const pct = fin(m?.percent);
		if (!m || pct === null) continue;
		const limited = m.limited === true;
		const used = Math.max(0, Math.min(100, pct));
		out.push({
			harness: "opencode",
			account: "opencode-go",
			window,
			label,
			usedPercent: limited ? 100 : used,
			reached: limited || used >= 100,
			resetsAt: fin(m.resetsAt),
			at,
			plan: "Go",
		});
	}
	return out;
}

/** One ask of OpenCode's server: not running, its answer, or a failure. */
export type OpencodeUsageAnswer =
	| { running: false }
	| { running: true; ok: true; data: unknown }
	| { running: true; ok: false };

/**
 * Asks OpenCode's shared server for its usage limits, only when it runs,
 * over HTTP at the address in OpenCode's own `service.json` (never through
 * `opencode api`, which starts a server when none runs).
 */
export async function askOpencodeUsage(): Promise<OpencodeUsageAnswer> {
	const table = await freshProcessSnapshot(10_000);
	if (!table || !opencodeServiceRunning(table)) return { running: false };
	const r = await opencodeRequest(
		table,
		"GET",
		"/api/experimental/usage/limits",
		{
			timeoutMs: 15_000,
			httpOnly: true,
		},
	);
	if (!r.ok) return { running: true, ok: false };
	const body = obj(r.body);
	return {
		running: true,
		ok: true,
		data: body && "data" in body ? body.data : null,
	};
}

const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");

/**
 * OpenCode hard stops and answers written since `cursor` (the newest
 * `session_message.time_updated` read; null on the first read: only the
 * last `firstMs`). OpenCode writes an assistant row when a turn starts and
 * updates it with its error or finish later, so the cursor follows updates,
 * not new rows; rows at the cursor are read again (a reading read twice is
 * saved once). Opens the database read-only; a missing database or an
 * older OpenCode (no `session_message`) gives nothing.
 */
export function readOpencodeLimits(
	path: string,
	cursor: number | null,
	now: number,
	firstMs: number,
): {
	cursor: number | null;
	limits: LimitState[];
	answered: Map<string, number>;
} {
	const none = { cursor, limits: [], answered: new Map<string, number>() };
	let db: DatabaseSyncType | null = null;
	try {
		db = new DatabaseSync(path, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 500");
		const top = db
			.prepare("SELECT max(time_updated) AS t FROM session_message")
			.get() as { t: number | null } | undefined;
		const max = fin(top?.t);
		if (max === null || max === cursor) return { ...none, cursor: max };
		const from = cursor ?? now - firstMs;
		const rows = db
			.prepare(
				`SELECT time_created AS t,
	json_extract(data, '$.model.providerID') AS provider,
	json_extract(data, '$.error.type') AS errorType,
	json_extract(data, '$.error.retryAfterMs') AS retryAfterMs,
	json_extract(data, '$.error.message') AS message
FROM session_message
WHERE time_updated >= ? AND time_updated <= ? AND type = 'assistant'
	AND json_extract(data, '$.error.type') = 'provider.go-limit'`,
			)
			.all(from, max) as unknown as OpencodeRow[];
		const answers = db
			.prepare(
				`SELECT json_extract(data, '$.model.providerID') AS provider, max(time_updated) AS t
FROM session_message
WHERE time_updated >= ? AND time_updated <= ? AND type = 'assistant'
	AND json_extract(data, '$.error') IS NULL
	AND json_extract(data, '$.finish') IS NOT NULL
GROUP BY provider`,
			)
			.all(from, max) as { provider: string | null; t: number }[];
		const limits: LimitState[] = [];
		for (const r of rows) {
			const l = opencodeLimit({
				t: Number(r.t),
				provider: str(r.provider),
				errorType: str(r.errorType),
				retryAfterMs: fin(r.retryAfterMs),
				message: str(r.message),
			});
			if (l) limits.push(l);
		}
		const answered = new Map<string, number>();
		for (const a of answers) {
			const t = fin(a.t);
			if (t !== null && str(a.provider))
				answered.set(answeredKey("opencode", a.provider!.slice(0, 80)), t);
		}
		return { cursor: max, limits, answered };
	} catch {
		return none;
	} finally {
		db?.close();
	}
}

export type AntigravityUsageAnswer =
	| { available: false }
	| { available: true; ok: true; data: unknown }
	| { available: true; ok: false };

const AGY_WINDOWS: Record<string, string> = {
	"5h": "5-hour",
	weekly: "Weekly",
};

/** Parses `agy usage --json` quota buckets into Pulsar limit states. */
export function antigravityUsageLimits(raw: unknown, at: number): LimitState[] {
	const groups = obj(obj(obj(raw)?.command)?.data)?.groups;
	if (!Array.isArray(groups)) return [];
	const out: LimitState[] = [];
	for (const group of groups) {
		const g = obj(group);
		const name = str(g?.name);
		const buckets = g?.buckets;
		if (!name || !Array.isArray(buckets)) continue;
		const plan = name.slice(0, 40);
		const account = name.toLowerCase().includes("gemini")
			? "gemini"
			: name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-|-$/g, "")
					.slice(0, 40) || "antigravity";
		for (const bucket of buckets) {
			const b = obj(bucket);
			const id = str(b?.id);
			const win = str(b?.window);
			const remRaw = fin(b?.remaining_fraction);
			if (!id || !win || remRaw === null) continue;
			const rem = Math.max(0, Math.min(1, remRaw));
			const usedPercent = Math.round((1 - rem) * 1000) / 10;
			const reset = time(b?.reset_time);
			out.push({
				harness: "antigravity",
				account,
				window: id.slice(0, 60),
				label:
					AGY_WINDOWS[win] ??
					str(b?.name)?.slice(0, 40) ??
					(win.slice(0, 40) || "Usage"),
				usedPercent,
				reached: rem <= 0,
				resetsAt: reset !== null && reset > 0 ? reset : null,
				at,
				plan,
			});
		}
	}
	return out;
}

/** Reads quota buckets from `agy usage --json` when `agy` is installed. */
export async function askAntigravityUsage(): Promise<AntigravityUsageAnswer> {
	const bin = which("agy");
	if (!bin) return { available: false };
	const r = await exec(bin, ["usage", "--json"], {
		timeoutMs: 10_000,
		maxBuffer: 512 * 1024,
		lane: "background",
	});
	if (!r.ok || !r.stdout.trim()) return { available: true, ok: false };
	try {
		return { available: true, ok: true, data: JSON.parse(r.stdout) };
	} catch {
		return { available: true, ok: false };
	}
}
