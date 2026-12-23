import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "../exec.ts";
import {
	opencodeRequest,
	opencodeServiceRunning,
} from "../harnesses/opencode-api.ts";
import type { LimitState } from "../http/wire.ts";
import { freshProcessSnapshot } from "../processes.ts";
import { harnessPath, which } from "../setup-kit/files.ts";
import { withReadOnlyDb } from "../sqlite.ts";
import { parseJsonSafe } from "../util.ts";
import { answeredKey, claudeWindow } from "./limits.ts";
import { fin, obj, str, time } from "./shared.ts";

export function claudeStatePath(): string {
	const dir = process.env.CLAUDE_CONFIG_DIR;
	return dir ? join(dir, ".claude.json") : join(homedir(), ".claude.json");
}

export { opencodeDbPath } from "../harnesses/opencode-transcript.ts";

const CLAUDE_WINDOWS = [
	"five_hour",
	"seven_day",
	"seven_day_opus",
	"seven_day_sonnet",
] as const;

export function claudeAccountPlan(state: unknown): string | null {
	const planName = str(obj(obj(state)?.oauthAccount)?.planDisplayName);
	return planName ? planName.slice(0, 40) : null;
}

export function claudeCachedLimits(state: unknown): LimitState[] {
	const s = obj(state);
	const cache = obj(s?.cachedUsageUtilization);
	const u = obj(cache?.utilization);
	const at = fin(cache?.fetchedAtMs);
	if (!u || at === null) return [];
	const plan = claudeAccountPlan(s);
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

export async function readClaudeCached(
	path: string,
	seen: number | null,
): Promise<{
	mtime: number;
	limits: LimitState[];
	plan: string | null;
} | null> {
	try {
		const st = await stat(path);
		const mtime = st.mtimeMs;
		if (!st.isFile() || mtime === seen) return null;
		if (st.size > 32 << 20) return { mtime, limits: [], plan: null };
		const text = await readFile(path, "utf8");
		const parsed = parseJsonSafe(text);
		if (parsed === null && text.trim() !== "null") return null;
		return {
			mtime,
			limits: claudeCachedLimits(parsed),
			plan: claudeAccountPlan(parsed),
		};
	} catch {
		return null;
	}
}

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

export type OpencodeUsageAnswer =
	| { running: false }
	| { running: true; ok: true; data: unknown }
	| { running: true; ok: false };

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
	try {
		return withReadOnlyDb(path, (db) => {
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
		});
	} catch {
		return none;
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
			const reset = time(b?.reset_time);
			out.push({
				harness: "antigravity",
				account,
				window: id.slice(0, 60),
				label:
					AGY_WINDOWS[win] ??
					str(b?.name)?.slice(0, 40) ??
					(win.slice(0, 40) || "Usage"),
				usedPercent: Math.round((1 - rem) * 1000) / 10,
				reached: rem <= 0,
				resetsAt: reset !== null && reset > 0 ? reset : null,
				at,
				plan,
			});
		}
	}
	return out;
}

export async function askAntigravityUsage(): Promise<AntigravityUsageAnswer> {
	const path = harnessPath();
	const bin = which("agy", path);
	if (!bin) return { available: false };
	const r = await exec(bin, ["usage", "--json"], {
		env: { ...process.env, PATH: path },
		timeoutMs: 10_000,
		maxBuffer: 512 * 1024,
		lane: "background",
	});
	if (!r.ok || !r.stdout.trim()) return { available: true, ok: false };
	const data = parseJsonSafe(r.stdout);
	return data === null && r.stdout.trim() !== "null"
		? { available: true, ok: false }
		: { available: true, ok: true, data };
}
