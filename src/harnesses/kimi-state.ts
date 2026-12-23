import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { headAsync } from "../util.ts";

export const KIMI_SESSION =
	/^session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const KIMI_CHILD = /^agent-\d{1,10}$/;
export function kimiTaskTitle(value: unknown): string | undefined {
	if (typeof value !== "string") return;
	return (
		value
			.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
			.trim()
			.slice(0, 160) || undefined
	);
}
interface KimiAgent {
	parentAgentId: string;
	profileName?: string;
}

export async function readKimiAgents(directory: string, sessionId: string) {
	const result = new Map<string, KimiAgent>();
	if (!KIMI_SESSION.test(sessionId) || basename(directory) !== sessionId)
		return result;
	try {
		const file = join(directory, "state.json");
		const info = await lstat(file);
		if (!info.isFile() || info.size > 1024 * 1024) return result;
		const data = JSON.parse(await headAsync(file, info.size));
		if (
			data.id !== sessionId ||
			!data.agents ||
			typeof data.agents !== "object"
		)
			return result;
		const canonical = await realpath(directory);
		const matches = (id: string, path: unknown) =>
			path === join(directory, "agents", id) ||
			path === join(canonical, "agents", id);
		const main = data.agents.main;
		if (main?.type !== "main" || !matches("main", main.homedir)) return result;
		const candidates = new Map<string, KimiAgent>();
		for (const [key, value] of Object.entries(data.agents)) {
			if (!KIMI_CHILD.test(key) || !value || typeof value !== "object")
				continue;
			const row = value as Record<string, unknown>;
			const parent = row.parentAgentId;
			if (
				row.type !== "sub" ||
				typeof parent !== "string" ||
				!matches(key, row.homedir)
			)
				continue;
			const profile = (row.labels as { profileName?: unknown } | null)
				?.profileName;
			candidates.set(key, {
				parentAgentId: parent,
				...(typeof profile === "string" &&
					profile.length <= 120 &&
					!/\p{Cc}/u.test(profile) && { profileName: profile }),
			});
		}
		for (const [key, row] of candidates) {
			let parent = row.parentAgentId;
			const seen = new Set([key]);
			while (
				parent !== "main" &&
				!result.has(parent) &&
				!seen.has(parent) &&
				seen.size < 64
			) {
				seen.add(parent);
				const next = candidates.get(parent);
				if (!next) break;
				parent = next.parentAgentId;
			}
			if (parent === "main" || result.has(parent)) result.set(key, row);
		}
	} catch {}
	return result;
}

export function kimiUsageDir() {
	return join(
		process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"),
		"sessions",
	);
}
