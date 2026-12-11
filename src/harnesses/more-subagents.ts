import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { processSnapshot } from "../processes.ts";
import { jsonLines } from "../transcripts/summary.ts";
import type { Agent } from "../types.ts";
import { BoundedMap, headAsync, tailAsync } from "../util.ts";
import { codexControlReady, codexRpc } from "./codex-rpc.ts";
import { codexTaskAddress } from "./codex-spawn.ts";
import { ompChildKey, ompRootId } from "./omp-child-id.ts";
import { opencodeGet, opencodeServiceRunning } from "./opencode-api.ts";
import { lastPiModel } from "./pi-session-metadata.ts";
import { hostSessionId, locatePiStyle } from "./pi-sessions.ts";
import { parsePi } from "./pi-transcript.ts";
import {
	epochMs,
	isFile,
	lstatOrNull,
	realpathOrNull,
	subagentRow,
	textTrimmed,
} from "./shared.ts";
import type { FoundSubagent, SubagentTranscript } from "./types.ts";

/** Subagents of omp, Codex and OpenCode. Claude Code's are in claude-subagents.ts. */

export const IDLE_MAX_MS = 30 * 60_000;
export const OMP_QUIET_MS = 10 * 60_000;
const SUBAGENT_KEY = /^[A-Za-z0-9._-]{1,100}$/;

// --- omp ---------------------------------------------------------------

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
export const ompSubagentReads = { bytes: 0 };
const ompFiles = new WeakMap<
	Agent,
	{ file: string; at: number; id: string | null; pid: number | null }
>();
const OMP_FILE_MS = 5000;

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

async function ownsOmpSession(
	owner: unknown,
	parentId: string,
	parentPath: string,
	getCanonicalParent: () => Promise<string | null>,
): Promise<boolean> {
	if (owner === parentId || owner === parentPath) return true;
	if (typeof owner !== "string" || owner.length > 4096 || !isAbsolute(owner))
		return false;
	const canonical = await getCanonicalParent();
	return canonical !== null && canonical === (await realpathOrNull(owner));
}

export async function ompSubagentStamp(agent: Agent): Promise<string | null> {
	const dir = await ompFolder(agent);
	if (!dir) return null;
	return stat(dir).then(
		(s) => String(s.mtimeMs),
		() => null,
	);
}

export async function listOmpSubagents(
	agent: Agent,
	now = Date.now(),
): Promise<FoundSubagent[]> {
	const dir = await ompFolder(agent);
	if (!dir) return [];
	const names = await readdir(dir).catch(() => null);
	if (!names) return [];
	const results = new Set(names.filter((n) => n.endsWith(".md")));
	const parentId = basename(dir).split("_").at(-1) ?? "";
	const parentPath = `${dir}.jsonl`;
	const rootId = ompRootId(`omp:${parentId}`);
	if (!rootId) return [];
	let realParent: Promise<string | null> | undefined;
	const getCanonical = () => (realParent ??= realpathOrNull(parentPath));
	const out: FoundSubagent[] = [];
	const seen = new Set<string>();
	const ambiguous = new Set<string>();
	for (const f of names) {
		if (!f.endsWith(".jsonl")) continue;
		const key = f.slice(0, -".jsonl".length);
		if (!SUBAGENT_KEY.test(key)) continue;
		const file = join(dir, f);
		const st = await lstatOrNull(file);
		if (!st?.isFile()) continue;
		let hit = ompCache.get(file);
		if (hit && (hit.ino !== st.ino || st.size < hit.size)) hit = undefined;
		if (!hit || hit.size !== st.size || hit.mtimeMs !== st.mtimeMs) {
			let sessionId: string | null = null;
			const head = await headAsync(file, 8192);
			ompSubagentReads.bytes += head.length;
			const header = jsonLines(head).find((row) => row.type === "session");
			const belongs =
				header &&
				typeof header.id === "string" &&
				SUBAGENT_KEY.test(header.id) &&
				(await ownsOmpSession(
					header.parentSession,
					parentId,
					parentPath,
					getCanonical,
				));
			if (belongs) sessionId = header.id as string;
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
		out.push(
			subagentRow({
				key: childKey,
				ompRootId: rootId,
				ompTaskKey: key,
				name: key,
				kind: "task",
				state: done ? "done" : "running",
				waitStatus: finished ? "gone" : done ? "unknown" : "busy",
				startedAt: hit.startedAt,
				updatedAt: st.mtimeMs,
				finishedAt: done ? st.mtimeMs : null,
				sessionId: hit.sessionId,
				model: hit.model,
				file,
			}),
		);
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
		if (!(await lstatOrNull(file))?.isFile()) return false;
		const header = jsonLines(await headAsync(file, 8192).catch(() => "")).find(
			(row) => row.type === "session",
		);
		if (header?.id !== sub.sessionId) return false;
		const parentPath = `${dirname(file)}.jsonl`;
		return ownsOmpSession(
			header.parentSession,
			sub.ompRootId!.slice(4),
			parentPath,
			() => realpathOrNull(parentPath),
		);
	};
	if (!(await validate())) return null;
	return {
		source: { kind: "file", path: file, headerLine: true, validate },
		parse: parsePi,
	};
}

// --- Codex -------------------------------------------------------------

interface CodexThread {
	source?: {
		subAgent?: {
			thread_spawn?: { parent_thread_id?: string; agent_path?: string };
		};
	};
	id?: string;
	cwd?: string;
	parentThreadId?: string | null;
	agentNickname?: string | null;
	agentRole?: string | null;
	name?: string | null;
	preview?: string | null;
	createdAt?: number;
	updatedAt?: number;
	status?: { type?: string } | null;
	canAcceptDirectInput?: boolean | null;
	path?: string | null;
}

export async function listCodexSubagents(
	agent: Agent,
): Promise<FoundSubagent[]> {
	if (!agent.sessionId || !(await codexControlReady())) return [];
	const threads: CodexThread[] = [];
	const seen = new Set<string>();
	let cursor: string | null = null;
	try {
		do {
			const [page] = (await codexRpc(
				[
					[
						"thread/list",
						{
							sourceKinds: ["subAgentThreadSpawn"],
							ancestorThreadId: agent.sessionId,
							limit: 100,
							...(cursor && { cursor }),
						},
					],
				],
				{ timeoutMs: 4000, experimental: true },
			)) as [{ data?: CodexThread[]; nextCursor?: string | null }];
			if (!Array.isArray(page?.data)) break;
			threads.push(...page.data);
			cursor = page.nextCursor ?? null;
			if (!cursor || seen.has(cursor)) break;
			seen.add(cursor);
		} while (cursor);
	} catch {
		return [];
	}
	const ids = new Set(threads.map((t) => t.id));
	const mine = new Set([agent.sessionId]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const t of threads)
			if (
				t.id &&
				!mine.has(t.id) &&
				t.parentThreadId &&
				mine.has(t.parentThreadId)
			) {
				mine.add(t.id);
				grew = true;
			}
	}
	const out: FoundSubagent[] = [];
	for (const t of threads) {
		if (
			!t.id ||
			t.id === agent.sessionId ||
			!mine.has(t.id) ||
			!SUBAGENT_KEY.test(t.id)
		)
			continue;
		const status = t.status?.type;
		const updatedAt = epochMs(t.updatedAt) || epochMs(t.createdAt);
		const state =
			agent.status === "gone"
				? "done"
				: status === "active"
					? "running"
					: status === "idle"
						? "idle"
						: "done";
		const spawn = t.source?.subAgent?.thread_spawn;
		const parent = t.parentThreadId ?? null;
		const address =
			spawn?.parent_thread_id === parent
				? codexTaskAddress(spawn?.agent_path)
				: undefined;
		out.push(
			subagentRow({
				key: t.id,
				...(address && { codexTaskAddress: address }),
				name:
					textTrimmed(t.agentNickname, 80) ??
					textTrimmed(t.name, 80) ??
					textTrimmed(t.preview, 80) ??
					"Subagent",
				kind: "thread",
				agentType: textTrimmed(t.agentRole, 80),
				description: textTrimmed(t.preview, 300),
				state,
				waitStatus:
					agent.status === "gone"
						? "gone"
						: status === "active"
							? "busy"
							: status === "idle"
								? "idle"
								: "unknown",
				startedAt: epochMs(t.createdAt),
				updatedAt,
				finishedAt: state === "done" ? updatedAt : null,
				parentKey:
					parent && parent !== agent.sessionId && ids.has(parent)
						? parent
						: null,
				sessionId: t.id,
				...(typeof t.cwd === "string" && isAbsolute(t.cwd) && { cwd: t.cwd }),
				...(state !== "done" &&
					t.canAcceptDirectInput === true && { direct: true }),
				file: typeof t.path === "string" && t.path ? t.path : null,
			}),
		);
	}
	const addresses = new Set<string>();
	const ambiguous = new Set<string>();
	for (const { codexTaskAddress: address } of out) {
		if (!address) continue;
		if (addresses.has(address)) ambiguous.add(address);
		addresses.add(address);
	}
	for (const row of out)
		if (row.codexTaskAddress && ambiguous.has(row.codexTaskAddress))
			delete row.codexTaskAddress;
	return out;
}

// --- OpenCode ----------------------------------------------------------

interface OpencodeSession {
	id?: string;
	parentID?: string | null;
	location?: { directory?: string };
	directory?: string;
	title?: string | null;
	agent?: string | null;
	time?: { created?: number; updated?: number };
}

export async function listOpencodeSubagents(
	agent: Agent,
	now = Date.now(),
): Promise<FoundSubagent[]> {
	if (!agent.sessionId || !SUBAGENT_KEY.test(agent.sessionId)) return [];
	const table = await processSnapshot();
	if (!opencodeServiceRunning(table)) return [];
	const [first, active] = await Promise.all([
		opencodeGet<OpencodeSession[]>(
			table,
			`/api/session?parentID=${encodeURIComponent(agent.sessionId)}`,
		),
		opencodeGet<Record<string, { type?: string }>>(
			table,
			"/api/session/active",
		),
	]);
	const running = active ?? {};
	const sessions: (OpencodeSession & { id: string; parentID: string })[] = [];
	const seen = new Set([agent.sessionId]);
	const append = (parent: string, rows: OpencodeSession[] | null) => {
		if (!Array.isArray(rows)) return;
		for (const row of rows) {
			if (
				!row?.id ||
				row.parentID !== parent ||
				!SUBAGENT_KEY.test(row.id) ||
				seen.has(row.id)
			)
				continue;
			seen.add(row.id);
			sessions.push({ ...row, id: row.id, parentID: parent });
		}
	};
	append(agent.sessionId, first);
	if (sessions.length) {
		const recent = await opencodeGet<OpencodeSession[]>(
			table,
			"/api/session?limit=500&order=desc",
		);
		const byParent = new Map<string, OpencodeSession[]>();
		for (const row of Array.isArray(recent) ? recent : []) {
			if (!row?.parentID) continue;
			const list = byParent.get(row.parentID) ?? [];
			list.push(row);
			byParent.set(row.parentID, list);
		}
		for (const s of sessions) append(s.id, byParent.get(s.id) ?? null);
	}
	return sessions.map((s) => {
		const updatedAt = epochMs(s.time?.updated) || epochMs(s.time?.created);
		const cwd = s.location?.directory ?? s.directory;
		const state =
			agent.status === "gone"
				? "done"
				: running[s.id]?.type === "running"
					? "running"
					: now - updatedAt < IDLE_MAX_MS
						? "idle"
						: "done";
		return subagentRow({
			key: s.id,
			...(typeof cwd === "string" && isAbsolute(cwd) && { cwd }),
			name: textTrimmed(s.title, 80) ?? "Subagent",
			kind: "session",
			agentType: textTrimmed(s.agent, 80),
			state,
			waitStatus:
				agent.status === "gone"
					? "gone"
					: !active || typeof active !== "object" || Array.isArray(active)
						? "unknown"
						: !Object.hasOwn(active, s.id)
							? "idle"
							: active[s.id]?.type === "running"
								? "busy"
								: "unknown",
			startedAt: epochMs(s.time?.created),
			updatedAt,
			finishedAt: state === "done" ? updatedAt : null,
			parentKey: s.parentID === agent.sessionId ? null : s.parentID,
			sessionId: s.id,
		});
	});
}
