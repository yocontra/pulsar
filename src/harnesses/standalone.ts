import { realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { execLsof, freshProcessSnapshot, processStart } from "../processes.ts";
import { headAsync } from "../util.ts";
import { codexRolloutIdentity } from "./codex-child-ident.ts";
import { codexHome } from "./codex-rpc.ts";
import { CODEX_THREAD_ID, rolloutThreadId } from "./codex-spawn.ts";
import { piAgentDir } from "./pi-paths.ts";
import { readNativeJournal } from "./pi-sessions.ts";
import { ompWorkerKind } from "./simple-ident.ts";
import type { Scanned } from "./types.ts";

export function journalOwners(stdout: string, root: string) {
	const files = new Map<number, Set<string>>();
	let pid = 0;
	for (const line of stdout.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		if (!pid || !line.startsWith("n") || !line.endsWith(".jsonl")) continue;
		const path = line.slice(1);
		if (!path.startsWith(root)) continue;
		let set = files.get(pid);
		if (!set) {
			set = new Set();
			files.set(pid, set);
		}
		set.add(path);
	}
	return files;
}

// Discover only sessions whose own process holds an unambiguous journal.
// Existing registrations own their status and are never replaced by this fallback.
export async function standaloneSessions(
	harness: "pi" | "omp" | "codex",
	known: readonly number[] = [],
) {
	const sessions: Scanned[] = [];
	const table = await freshProcessSnapshot();
	if (!table || process.platform === "win32") return sessions;
	// lsof prints resolved paths.
	const folder = await realpath(
		join(harness === "codex" ? codexHome() : piAgentDir(harness), "sessions"),
	).catch(() => null);
	if (!folder) return sessions;
	const root = folder + sep;
	const skip = new Set(known);
	const candidates: number[] = [];
	for (const { pid, args } of table.values()) {
		const [exe, command] = args.split(/\s+/, 2);
		if (
			skip.has(pid) ||
			basename(exe ?? "") !== harness ||
			ompWorkerKind(args) ||
			// Global options can come before the command.
			(harness === "codex" && /\sapp-server(\s|$)/.test(args)) ||
			command === "acp"
		)
			continue;
		candidates.push(pid);
	}
	if (!candidates.length) return sessions;
	const result = await execLsof(
		["-n", "-P", "-w", "-Fpn", "-p", candidates.join(",")],
		{
			timeoutMs: 3000,
			maxBuffer: 8 * 1024 * 1024,
			lane: "background",
		},
	);
	// Truncation can make multiple journals appear unambiguous.
	if (result.overflow || result.timedOut || (!result.ok && result.code !== 1))
		return sessions;
	const owners = journalOwners(result.stdout, root);
	for (const pid of candidates) {
		const held = owners.get(pid);
		if (held?.size !== 1) continue;
		const file = [...held][0]!;
		const id =
			harness === "codex"
				? rolloutThreadId(file)
				: basename(file, ".jsonl").slice(-36);
		if (!id || !CODEX_THREAD_ID.test(id)) continue;
		const birth = await processStart(pid, "background");
		if (!birth) continue;
		if (harness === "codex") {
			const header = await headAsync(file, 1024 * 1024).catch(() => "");
			const thread = codexRolloutIdentity(id, header.split("\n", 1)[0] ?? "");
			if (!thread?.cwd || thread.parentId) continue;
			sessions.push({
				harness,
				sessionId: id,
				pid,
				cwd: thread.cwd,
				status: "unknown",
				meta: { processStart: birth },
			});
		} else {
			if (file.slice(root.length).split(sep).length !== 2) continue;
			const journal = await readNativeJournal(file, id).catch(() => null);
			if (!journal) continue;
			sessions.push({
				harness,
				pidOnly: true,
				sessionId: `pid:${pid}`,
				pid,
				cwd: journal.cwd,
				status: "unknown",
				meta: { processStart: birth, resumeKey: `${harness}:${id}` },
			});
		}
	}
	return sessions;
}
