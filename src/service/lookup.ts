import {
	isAbsolute,
	join,
	normalize,
	posix,
	relative,
	sep,
	win32,
} from "node:path";
import { worktreeIdentity } from "../git.ts";
import type {
	AgentRow,
	AskRequest,
	AskResponse,
	ProjectOverlaps,
} from "../http/wire.ts";
import { isAutoTag } from "../tags.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import { type AgentWork, parseQuestion, rank, workFrom } from "./ask-core.ts";
import type { Principal } from "./caller.ts";
import { type PoolView, splitAddress } from "./pool.ts";
import type { Transcripts } from "./transcripts.ts";
import type { Views } from "./views.ts";

/** Anonymous pull-only `unknown:anon_*` entries with no task context. */
function isGhostUnknown(r: AgentRow): boolean {
	return (
		r.harness === "unknown" &&
		/^unknown:anon_/.test(r.id) &&
		!r.activity &&
		r.reach === "pull" &&
		!r.tags.some((t) => !isAutoTag(t))
	);
}

/** Agents whose logs one question may read. */
const MAX_READ = 150;
/** Transcript pages read per agent (newest first). */
const PAGES = 2;
/** Agents kept in the index. */
const MAX_CACHED = 300;
const CONCURRENCY = 8;

function inside(root: string, path: string) {
	const rel = relative(root, path);
	return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)
		? null
		: rel;
}

/**
 * Ask, answered locally: who works on a file, a PR, a branch or a project,
 * from the registry and a touched-files index built from session logs.
 * Nobody is woken. The index is lazy: an agent's log is read only when a
 * question needs it, and re-read only when its fingerprint (size + mtime)
 * changed. Local agents only; federation serves `local()` to peers and merges.
 */
export class Lookup {
	private readonly views: Views;
	private readonly transcripts: Transcripts;
	private readonly pool?: () => PoolView | null;
	/** Agent id → its work at a transcript fingerprint; Map order is LRU. */
	private cache = new Map<string, { stamp: string; work: AgentWork }>();
	/** Log reads done so far (tests check the cache). */
	reads = 0;

	constructor(deps: {
		views: Views;
		transcripts: Transcripts;
		pool?: () => PoolView | null;
	}) {
		this.views = deps.views;
		this.transcripts = deps.transcripts;
		this.pool = deps.pool;
	}

	/** Answers a question from this node's agents. */
	async local(
		q: AskRequest,
		opts: {
			localOnly?: boolean;
			sharedOnly?: boolean;
			excludeId?: string;
		} = {},
	): Promise<AskResponse> {
		const rawSelector = q.selector?.trim() || "*";
		const selector = rawSelector.startsWith("select:")
			? rawSelector.slice(7).trim() || "*"
			: rawSelector;
		const matched = this.views
			.matching(selector)
			.filter(
				(row) =>
					(!opts.sharedOnly || row.shared === true) && !isGhostUnknown(row),
			);
		// `localOnly`: this machine's agents (what federation serves to peers).
		const rows = opts.localOnly
			? matched.filter((r) => !r.id.includes("/"))
			: matched;
		const intent = parseQuestion(q.question, rows);
		const needsLogs =
			intent.paths.length +
				intent.numbers.length +
				intent.agents.length +
				intent.words.length >
			0;
		const work = new Map<string, AgentWork>();
		if (needsLogs) {
			const named = intent.agents;
			const candidates = rows
				.filter((r) => r.hasTranscript)
				.sort(
					(a, b) =>
						Number(named.includes(b.name.toLowerCase())) -
							Number(named.includes(a.name.toLowerCase())) ||
						b.lastSeen - a.lastSeen,
				)
				.slice(0, MAX_READ);
			let next = 0;
			await Promise.all(
				Array.from({ length: CONCURRENCY }, async () => {
					while (next < candidates.length) {
						const r = candidates[next++]!;
						const w = await this.workFor(r);
						if (w) work.set(r.id, w);
					}
				}),
			);
		}
		return rank(
			q.question,
			intent,
			rows,
			(r) => work.get(r.id) ?? null,
			undefined,
			undefined,
			opts.excludeId,
		);
	}

	/** Each home node verifies the Git identity of its own linked worktrees.
	 * An older peer can still supply same-path evidence via transcript reads. */
	async overlaps(
		project: string,
		machine: string | undefined,
		as: Principal,
		opts: { localOnly?: boolean; limit?: number } = {},
	): Promise<ProjectOverlaps> {
		const rows = this.views
			.rows("normal", true)
			.filter(
				(r) =>
					r.project === project &&
					(!machine || r.machineId === machine) &&
					(!opts.localOnly || !splitAddress(r.id)),
			);
		type Participant = { id: string; name: string; event?: string };
		const counterparts = new Map<
			string,
			{
				path: string;
				machine: string;
				roots: Set<string>;
				agents: Participant[];
			}
		>();
		const paths = new Map<
			string,
			{ path: string; machine: string; agents: Participant[] }
		>();
		const candidates = rows.slice(
			0,
			Math.min(MAX_READ, opts.limit ?? MAX_READ),
		);
		let skipped = rows.length - candidates.length;
		const peerResults: ProjectOverlaps[] = [];
		const completed = new Set<string>();
		const linkedUnavailable: string[] = [];
		const pool = opts.localOnly ? null : this.pool?.();
		if (pool?.projectOverlaps) {
			const groups = new Map<string, number>();
			for (const row of candidates)
				if (splitAddress(row.id))
					groups.set(row.machineId, (groups.get(row.machineId) ?? 0) + 1);
			const queued = groups.entries();
			await Promise.all(
				Array.from({ length: Math.min(CONCURRENCY, groups.size) }, async () => {
					for (const [machineId, count] of queued) {
						try {
							const result = await pool.projectOverlaps!(
								machineId,
								project,
								as,
								count,
							);
							if (!result) {
								linkedUnavailable.push(
									pool.machine(machineId)?.name ?? machineId,
								);
								continue;
							}
							peerResults.push(result);
							completed.add(machineId);
						} catch {
							completed.add(machineId);
							skipped += count;
						}
					}
				}),
			);
		}
		let index = 0;
		const worker = async () => {
			while (index < candidates.length) {
				const row = candidates[index++]!;
				if (completed.has(row.machineId)) continue;
				try {
					const work = await this.workFor(row, as);
					if (!work) {
						skipped++;
						continue;
					}
					const repo =
						row.cwd && !splitAddress(row.id) && work.touches.length
							? await worktreeIdentity(row.cwd)
							: null;
					for (const touch of work.touches) {
						const remote = splitAddress(row.id);
						if (
							remote
								? !(
										posix.isAbsolute(touch.path) || win32.isAbsolute(touch.path)
									)
								: !isAbsolute(touch.path)
						)
							continue;
						const raw = remote ? touch.path : normalize(touch.path);
						const fromCwd = repo && row.cwd ? inside(row.cwd, raw) : null;
						const absolute =
							repo && fromCwd !== null ? join(repo.folder, fromCwd) : raw;
						const key = JSON.stringify([row.machineId, absolute]);
						const item = paths.get(key) ?? {
							machine: row.machine ?? row.machineId,
							path: absolute,
							agents: [],
						};
						const participant = {
							id: row.id,
							name: row.name,
							event: touch.event,
						};
						if (!item.agents.some((agent) => agent.id === row.id))
							item.agents.push(participant);
						if (repo) {
							const path = inside(repo.top, absolute);
							if (path) {
								const groupKey = JSON.stringify([
									row.machineId,
									repo.common,
									path,
								]);
								const group = counterparts.get(groupKey) ?? {
									path: path.split(sep).join("/"),
									machine: item.machine,
									roots: new Set<string>(),
									agents: [],
								};
								group.roots.add(repo.top);
								if (!group.agents.some((agent) => agent.id === row.id))
									group.agents.push(participant);
								counterparts.set(groupKey, group);
							}
						}
						paths.set(key, item);
					}
				} catch {
					skipped++;
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker),
		);
		return {
			items: [
				...[...paths.values()].filter((p) => p.agents.length > 1),
				...peerResults.flatMap((result) => result.items),
			].sort(
				(a, b) =>
					a.path.localeCompare(b.path) || a.machine.localeCompare(b.machine),
			),
			counterparts: [
				...[...counterparts.values()]
					.filter((group) => group.roots.size > 1)
					.map(({ path, machine, agents }) => ({ path, machine, agents })),
				...peerResults.flatMap((result) => result.counterparts),
			].sort(
				(a, b) =>
					a.path.localeCompare(b.path) || a.machine.localeCompare(b.machine),
			),
			skipped:
				skipped + peerResults.reduce((sum, result) => sum + result.skipped, 0),
			...(linkedUnavailable.length && {
				linkedUnavailable: linkedUnavailable.sort(),
			}),
		};
	}

	/** What an agent's recent log says it touched; cached by fingerprint. */
	async workFor(row: AgentRow, as?: Principal): Promise<AgentWork | null> {
		const stamp =
			as && row.id.includes("/")
				? `remote:${row.lastSeen}:${Math.floor(Date.now() / 30_000)}`
				: await this.transcripts.stamp(row.id);
		if (!stamp) return null;
		const hit = this.cache.get(row.id);
		if (hit?.stamp === stamp) {
			this.cache.delete(row.id);
			this.cache.set(row.id, hit);
			return hit.work;
		}
		const events: TranscriptEvent[] = [];
		try {
			let cursor: string | null = null;
			for (let i = 0; i < PAGES; i++) {
				this.reads++;
				const page = await this.transcripts.page(row.id, cursor, as);
				if (!page.available) return null;
				events.unshift(...page.events);
				cursor = page.cursor;
				if (!cursor) break;
			}
		} catch {
			return null;
		}
		// The child has its own row. Its sidechain in a parent log is not a second author.
		const work = workFrom(
			row.id.includes("/sub:") ? events : events.filter((e) => !e.sidechain),
			row.cwd,
		);
		this.cache.delete(row.id);
		this.cache.set(row.id, { stamp, work });
		while (this.cache.size > MAX_CACHED) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.delete(oldest);
		}
		return work;
	}
}
