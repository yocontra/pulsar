import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { jsonLines } from "../transcripts/summary.ts";
import type { Agent } from "../types.ts";
import { BoundedMap, headAsync, tailAsync } from "../util.ts";
import { ompChildKey, ompRootId } from "./omp-child-id.ts";
import { lastPiModel } from "./pi-session-metadata.ts";
import { hostSessionId, locatePiStyle } from "./pi-sessions.ts";
import { parsePi } from "./pi-transcript.ts";
import type { FoundSubagent, SubagentTranscript } from "./types.ts";

/**
 * Subagents of omp, Codex and OpenCode. Claude Code's
 * are in claude-subagents.ts.
 */

export function subagentText(v: unknown, max: number): string | null {
	if (typeof v !== "string") return null;
	const t = v.replace(/\s+/g, " ").trim();
	return t ? t.slice(0, max) : null;
}

/** Seconds or milliseconds since the epoch, as milliseconds; 0 when unknown. */
export function subagentMs(v: unknown): number {
	const n = Number(v);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return n < 1e12 ? n * 1000 : n;
}

/**
 * Codex and OpenCode keep a finished child thread or session around (loaded,
 * "idle") long after its work. Idle counts as alive (waiting, reachable)
 * only this long after its last update; then it is done.
 */
export const IDLE_MAX_MS = 30 * 60_000;
/** An omp task with no exit record and no write for this long has died. */
export const OMP_QUIET_MS = 10 * 60_000;

/** Ids that may sit in a subagent id and a file name. */
export const SUBAGENT_KEY = /^[A-Za-z0-9._-]{1,100}$/;

// --- omp ---------------------------------------------------------------

/**
 * omp (18.22): a `task` subagent writes `<session>/<Name>.jsonl` in the
 * folder named for the parent's session file (line 2: `{"type":"session",
 * "parentSession":…}`), ends it with a `session_exit` record and leaves its
 * result in `<Name>.md`.
 */
interface OmpCached {
	ino: number;
	model: string | null;
	size: number;
	mtimeMs: number;
	startedAt: number;
	sessionId: string | null;
	exited: boolean;
}
const ompCache = new BoundedMap<string, OmpCached>(4000);

/** Bytes read from omp subagent files (tests check unchanged files are not re-read). */
export const ompSubagentReads = { bytes: 0 };

/**
 * Each agent's session file, so the sweep does not look it up every time;
 * looked up again after `OMP_FILE_MS` (the session may have moved: new,
 * resumed, forked).
 */
const ompFiles = new WeakMap<
	Agent,
	{ file: string; at: number; id: string | null; pid: number | null }
>();
const OMP_FILE_MS = 5000;

/**
 * The folder of this exact session. Another parent can share the same cwd.
 */
async function ompFolder(agent: Agent): Promise<string | null> {
	const id = hostSessionId(agent);
	const hit = ompFiles.get(agent);
	let file =
		hit &&
		hit.id === id &&
		hit.pid === agent.pid &&
		Date.now() - hit.at < OMP_FILE_MS &&
		(await isFile(hit.file))
			? hit.file
			: null;
	if (!file) {
		// HOME at call time: tests (and services) may point it elsewhere after start.
		const source = await locatePiStyle(
			"omp",
			agent,
			undefined,
			undefined,
			true,
		);
		file = source?.kind === "file" ? source.path : null;
		if (!file) {
			ompFiles.delete(agent);
			return null;
		}
		ompFiles.set(agent, { file, at: Date.now(), id, pid: agent.pid });
	}
	return file.slice(0, -".jsonl".length);
}

async function isFile(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null))?.isFile() ?? false;
}

export async function ompSubagentStamp(agent: Agent): Promise<string | null> {
	const dir = await ompFolder(agent);
	if (!dir) return null;
	try {
		return String((await stat(dir)).mtimeMs);
	} catch {
		return null;
	}
}

export async function listOmpSubagents(
	agent: Agent,
	now = Date.now(),
): Promise<FoundSubagent[]> {
	const dir = await ompFolder(agent);
	if (!dir) return [];
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const results = new Set(names.filter((n) => n.endsWith(".md")));
	const parentId = basename(dir).split("_").at(-1);
	const parentPath = `${dir}.jsonl`;
	const rootId = ompRootId(`omp:${parentId}`);
	if (!rootId) return [];
	let realParent: Promise<string | null> | undefined;
	const out: FoundSubagent[] = [];
	const seen = new Set<string>();
	const ambiguous = new Set<string>();
	for (const f of names) {
		if (!f.endsWith(".jsonl")) continue;
		const key = f.slice(0, -".jsonl".length);
		if (!SUBAGENT_KEY.test(key)) continue;
		const file = join(dir, f);
		const st = await lstat(file).catch(() => null);
		if (!st?.isFile()) continue;
		let hit = ompCache.get(file);
		if (hit && (hit.ino !== st.ino || st.size < hit.size)) hit = undefined;
		if (!hit || hit.size !== st.size || hit.mtimeMs !== st.mtimeMs) {
			// OMP can reuse a task name for a different child in the same folder.
			let sessionId: string | null = null;
			const head = await headAsync(file, 8192);
			ompSubagentReads.bytes += head.length;
			const header = jsonLines(head).find((row) => row.type === "session");
			const owner = header?.parentSession;
			let belongs = owner === parentId || owner === parentPath;
			if (
				!belongs &&
				typeof owner === "string" &&
				owner.length <= 4096 &&
				isAbsolute(owner)
			) {
				realParent ??= realpath(parentPath).catch(() => null);
				const canonical = await realParent;
				belongs =
					canonical !== null &&
					canonical === (await realpath(owner).catch(() => null));
			}
			if (
				header &&
				typeof header.id === "string" &&
				SUBAGENT_KEY.test(header.id) &&
				belongs
			) {
				sessionId = header.id;
			}
			const t =
				typeof header?.timestamp === "string"
					? Date.parse(header.timestamp)
					: Number.NaN;
			const startedAt = Number.isFinite(t) ? t : st.birthtimeMs || st.mtimeMs;
			const model =
				(hit?.sessionId === sessionId ? hit?.model : null) ?? lastPiModel(head);
			const tail = sessionId ? await tailAsync(file, 4096) : "";
			const last = jsonLines(tail).at(-1);
			ompSubagentReads.bytes += tail.length;
			hit = {
				ino: st.ino,
				model: lastPiModel(tail) ?? model,
				size: st.size,
				mtimeMs: st.mtimeMs,
				startedAt,
				sessionId,
				exited: last?.type === "custom" && last.customType === "session_exit",
			};
			ompCache.set(file, hit);
		}
		if (!hit.sessionId) continue;
		const childKey = ompChildKey(hit.sessionId);
		if (seen.has(childKey)) {
			ambiguous.add(childKey);
			continue;
		}
		seen.add(childKey);
		const finished =
			hit.exited || results.has(`${key}.md`) || agent.status === "gone";
		const done = finished || now - st.mtimeMs >= OMP_QUIET_MS;
		out.push({
			key: childKey,
			ompRootId: rootId,
			ompTaskKey: key,
			name: key,
			kind: "task",
			agentType: null,
			description: null,
			state: done ? "done" : "running",
			waitStatus: finished ? "gone" : done ? "unknown" : "busy",
			startedAt: hit.startedAt,
			updatedAt: st.mtimeMs,
			finishedAt: done ? st.mtimeMs : null,
			callId: null,
			parentKey: null,
			sessionId: hit.sessionId,
			model: hit.model,
			file,
		});
	}
	return out.filter((child) => !ambiguous.has(child.key));
}

export async function ompSubagentTranscript(
	_agent: Agent,
	sub: FoundSubagent,
): Promise<SubagentTranscript | null> {
	const file = sub.file;
	if (!file || !sub.sessionId || !sub.ompRootId) return null;
	const validate = async () => {
		if (!(await lstat(file).catch(() => null))?.isFile()) return false;
		const header = jsonLines(await headAsync(file, 8192).catch(() => "")).find(
			(row) => row.type === "session",
		);
		if (header?.id !== sub.sessionId) return false;
		const parentPath = `${dirname(file)}.jsonl`;
		const owner = header.parentSession;
		if (owner === sub.ompRootId!.slice(4) || owner === parentPath) return true;
		if (typeof owner !== "string" || !isAbsolute(owner) || owner.length > 4096)
			return false;
		const canonical = await realpath(parentPath).catch(() => null);
		return (
			canonical !== null &&
			canonical === (await realpath(owner).catch(() => null))
		);
	};
	if (!(await validate())) return null;
	// OMP rewrites the filename and padded title independently of the child UUID.
	return {
		source: { kind: "file", path: file, headerLine: true, validate },
		parse: parsePi,
	};
}

// --- Codex -------------------------------------------------------------

/**
 * Codex (0.169): a spawned agent is its own thread with
 * `source.subAgent.thread_spawn.parent_thread_id`. Most threads keep their
 * history in Codex's database, not a rollout, so the children come from
 * the app-server's `thread/list`, scoped to the root thread across workspaces. Without a running app-server none are listed.
 */
