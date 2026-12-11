import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { debugLog } from "../log.ts";
import { BoundedMap } from "../util.ts";
import type { HarnessIdent } from "./types.ts";

export interface ClaudeSessionRecord {
	pid: number;
	sessionId?: string;
	cwd?: string;
	name?: string;
	nameSource?: string;
	status?: string;
	waitingFor?: string;
	messagingSocketPath?: string;
	kind?: string;
	tmux?: string;
}

export function configDir(): string {
	return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

export function claudeSessionsDir(): string {
	return join(configDir(), "sessions");
}

const sessionCache = new BoundedMap<
	string,
	{
		mtimeMs: number;
		ctimeMs: number;
		size: number;
		ino: number;
		record: ClaudeSessionRecord;
	}
>(1000);

export async function readClaudeSession(
	pid: number,
): Promise<ClaudeSessionRecord | null> {
	const file = join(claudeSessionsDir(), `${pid}.json`);
	try {
		const st = await stat(file);
		const hit = sessionCache.get(file);
		if (
			hit &&
			hit.mtimeMs === st.mtimeMs &&
			hit.ctimeMs === st.ctimeMs &&
			hit.size === st.size &&
			hit.ino === st.ino
		)
			return hit.record;
		const record = JSON.parse(
			await readFile(file, "utf8"),
		) as ClaudeSessionRecord;
		sessionCache.set(file, {
			mtimeMs: st.mtimeMs,
			ctimeMs: st.ctimeMs,
			size: st.size,
			ino: st.ino,
			record,
		});
		return record;
	} catch (e) {
		sessionCache.delete(file);
		if ((e as NodeJS.ErrnoException).code !== "ENOENT")
			debugLog(
				`claude session ${pid}.json unreadable: ${(e as Error).message}`,
			);
		return null;
	}
}

export function claudeNameMeta(
	rec: ClaudeSessionRecord | null,
): Record<string, string> {
	if (!rec?.name) return {};
	return {
		claudeName: rec.name,
		harnessNameSource: rec.nameSource === "user" ? "user" : "auto",
	};
}

export const claudeIdent = {
	id: "claude",
	label: "Claude Code",

	matchProcess(args) {
		const argv0 = args.split(/\s+/)[0] ?? "";
		const exe = basename(argv0).toLowerCase();
		return exe === "claude" || /\/claude\/versions\//.test(argv0);
	},

	async currentSession(reg) {
		if (!reg.pid || process.env.PULSAR_SESSION_ID) return null;
		return (await readClaudeSession(reg.pid))?.sessionId ?? null;
	},

	async identify({ pid, sessionId, env }) {
		if (!pid) return {};
		const rec = await readClaudeSession(pid);
		const meta: Record<string, string> = {};
		if (rec?.messagingSocketPath) meta.socket = rec.messagingSocketPath;
		Object.assign(meta, claudeNameMeta(rec));
		return {
			sessionId:
				sessionId ?? rec?.sessionId ?? env.CLAUDE_CODE_SESSION_ID ?? null,
			...(rec?.cwd ? { cwd: rec.cwd } : {}),
			meta,
		};
	},
} satisfies HarnessIdent;
