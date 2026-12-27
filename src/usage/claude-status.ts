import { readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { stateDir } from "../paths.ts";
import { parseJsonSafe, writeFileAtomic } from "../util.ts";
import { fin, obj, time } from "./shared.ts";

export const claudeStatusPath = () => join(stateDir(), "claude-limits.json");

export async function cleanStaleClaudeStatusTemps(
	path = claudeStatusPath(),
	maxAgeMs = 60_000,
	now = Date.now(),
): Promise<number> {
	const dir = dirname(path);
	const prefix = `${basename(path)}.tmp-`;
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of entries) {
		if (!name.startsWith(prefix)) continue;
		const full = join(dir, name);
		try {
			const st = await stat(full);
			if (now - st.mtimeMs >= maxAgeMs) {
				await rm(full, { force: true });
				removed++;
			}
		} catch {}
	}
	return removed;
}

const MAX_RESET_WINDOW_MS = 35 * 86_400_000;

function parseResetMs(raw: unknown, now: number): number | null | "invalid" {
	if (raw === null || raw === undefined) return null;
	let ms: number | null;
	if (typeof raw === "number" && Number.isFinite(raw))
		ms = raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
	else if (typeof raw === "string") ms = time(raw);
	else return "invalid";
	if (ms === null || ms <= now || ms > now + MAX_RESET_WINDOW_MS)
		return "invalid";
	return ms;
}

// Match the native /usage cache format. Never persist the rest of the status line
// (workspace paths, transcript, session or account identifiers).
export async function captureClaudeStatus(
	input: string,
	path = claudeStatusPath(),
	now = Date.now(),
) {
	const limits = obj(obj(parseJsonSafe(input))?.rate_limits);
	const utilization: Record<
		string,
		{ utilization: number; resets_at: number | null }
	> = {};
	const primary: string[] = [];
	const fallback: string[] = [];
	for (const [key, label] of [
		["five_hour", "5h"],
		["seven_day", "7d"],
		["seven_day_opus", "opus"],
		["seven_day_sonnet", "sonnet"],
	] as const) {
		const window = obj(limits?.[key]);
		const used = fin(window?.used_percentage) ?? fin(window?.utilization);
		if (used === null || used < 0 || used > 100) continue;
		const reset = parseResetMs(window?.resets_at, now);
		if (reset === "invalid") continue;
		utilization[key] = { utilization: used, resets_at: reset };
		const text = `${label} ${Math.round(used)}%`;
		if (key === "five_hour" || key === "seven_day") primary.push(text);
		else fallback.push(text);
	}
	const parts = primary.length ? primary : fallback;
	if (Object.keys(utilization).length)
		await writeFileAtomic(
			path,
			JSON.stringify({
				cachedUsageUtilization: { fetchedAtMs: now, utilization },
			}),
			{ mode: 0o600, dirMode: 0o700 },
		);
	return parts.join(" · ");
}
