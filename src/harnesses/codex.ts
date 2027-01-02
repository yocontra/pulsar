import { access, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { lazyCrypto } from "../lazy.ts";
import { pidAlive } from "../processes.ts";
import { type Action, cliUndo, skillFor } from "../setup-kit/actions.ts";
import {
	exists,
	runCli,
	setTomlKey,
	tomlSection,
	tryCli,
	which,
} from "../setup-kit/files.ts";
import { withReadOnlyDb } from "../sqlite.ts";
import { codexTurnFailed } from "../transcripts/turn-outcome.ts";
import { MAX_BLOCK_SECONDS } from "../types.ts";
import {
	BoundedMap,
	headAsync,
	lastModel,
	statAsync,
	tailAsync,
} from "../util.ts";
import { codexRolloutIdentity } from "./codex-child-ident.ts";
import { CODEX_THREAD_ID, codexIdent } from "./codex-ident.ts";
import { codexPending, codexPendingPlan } from "./codex-interactions.ts";
import { codexNames, searchCodexNames } from "./codex-names.ts";
import { CodexPlanReview } from "./codex-plan-review.ts";
import { wakeCodexQueue } from "./codex-queue.ts";
import {
	CodexRpcError,
	codexControlAvailable,
	codexControlReady,
	codexHome,
	codexRpc,
} from "./codex-rpc.ts";
import { rolloutThreadId } from "./codex-spawn.ts";
import { codexStatuses } from "./codex-status.ts";
import { replyTerminal, terminalPermission } from "./codex-terminal.ts";
import { codexThreadHistory } from "./codex-thread-history.ts";
import { codexHost, lastCodexHostPid } from "./codex-threads.ts";
import { parseCodex } from "./codex-transcript.ts";
import { CodexWatch } from "./codex-watch.ts";
import { listCodexSubagents } from "./more-subagents.ts";
import { StatCache, TtlMissCache } from "./shared.ts";
import { standaloneSessions } from "./standalone.ts";
import type {
	HarnessDriver,
	LiveStatus,
	Scanned,
	ServerPrompt,
} from "./types.ts";

const codexFiles = new BoundedMap<string, { path: string; at: number }>(500);
const codexMisses = new TtlMissCache<string, number>(60_000, 1000);
export const codexMissRetry = { ms: 2000 };

export async function codexRolloutAsync(
	threadId: string,
): Promise<string | null> {
	const root = join(codexHome(), "sessions");
	const cacheKey = `${root}\0${threadId}`;
	const cached = codexFiles.get(cacheKey);
	if (
		cached &&
		Date.now() - cached.at < 5000 &&
		(await access(cached.path).then(
			() => true,
			() => false,
		))
	)
		return cached.path;
	const missedAt = codexMisses.get(cacheKey);
	if (missedAt !== undefined && Date.now() - missedAt < codexMissRetry.ms)
		return null;
	const indexed = CODEX_THREAD_ID.test(threadId)
		? indexedRollout(threadId)
		: null;
	if (indexed && (await statAsync(indexed))) {
		codexFiles.set(cacheKey, { path: indexed, at: Date.now() });
		return indexed;
	}
	const newest = async (dir: string, n?: number) =>
		(await readdir(dir)).sort().reverse().slice(0, n);
	try {
		const days: string[] = [];
		for (const y of await newest(root, 2))
			for (const m of await newest(join(root, y), 2))
				for (const d of await newest(join(root, y, m)))
					days.push(join(root, y, m, d));
		for (const dir of days.slice(0, 31)) {
			const file = (await newest(dir)).find((f) =>
				CODEX_THREAD_ID.test(threadId)
					? rolloutThreadId(f) === threadId
					: f.endsWith(`${threadId}.jsonl`),
			);
			if (file) {
				codexFiles.set(cacheKey, { path: join(dir, file), at: Date.now() });
				codexMisses.delete(cacheKey);
				return join(dir, file);
			}
		}
	} catch {}
	codexMisses.set(cacheKey, Date.now());
	return null;
}

export async function codexLatestPlan(id: string) {
	return codexPendingPlan(await codexRolloutAsync(id));
}

const planReview = new CodexPlanReview(codexLatestPlan);

async function recentTurns(threadId: string, limit: number) {
	const [turns] = (await codexRpc(
		[["thread/turns/list", { threadId, limit }]],
		{ timeoutMs: 3000 },
	)) as [{ data?: Array<{ id?: string; status?: string }> }];
	return Array.isArray(turns?.data) ? turns.data : [];
}

async function latestTurn(threadId: string) {
	return (await recentTurns(threadId, 1))[0];
}

async function codexTurnRuns(threadId: string): Promise<boolean | null> {
	if (!(await codexControlReady())) return null;
	const status = (await latestTurn(threadId))?.status;
	return status ? status === "inProgress" : null;
}

async function steerCodexTurn(threadId: string, text: string, child = false) {
	if (!(await codexControlReady())) return null;
	if (child) {
		const [read] = (await codexRpc(
			[["thread/read", { threadId, includeTurns: false }]],
			{
				experimental: true,
			},
		).catch(() => [])) as [
			{
				thread?: {
					id?: string;
					parentThreadId?: string | null;
					canAcceptDirectInput?: boolean;
				};
			}?,
		];
		if (
			read?.thread?.id !== threadId ||
			!read.thread.parentThreadId ||
			read.thread.canAcceptDirectInput !== true
		)
			return null;
	}
	const turn = await latestTurn(threadId).catch(() => null);
	if (turn?.status !== "inProgress" || !turn.id) return null;
	const via = "codex-steer";
	try {
		const [receipt] = (await codexRpc([
			[
				"turn/steer",
				{
					threadId,
					expectedTurnId: turn.id,
					input: [{ type: "text", text, text_elements: [] }],
					clientUserMessageId: lazyCrypto().randomUUID(),
				},
			],
		])) as [{ turnId?: string }];
		return receipt?.turnId === turn.id
			? { ok: true, via }
			: {
					ok: false,
					via,
					uncertain: true,
					detail: "Codex did not confirm steering the active turn.",
				};
	} catch (error) {
		if (
			error instanceof CodexRpcError &&
			(error.code === -32601 ||
				/no active turn|expected active turn|turn id mismatch|turn is not steerable/i.test(
					error.message,
				))
		)
			return null;
		return {
			ok: false,
			via,
			uncertain: !(error instanceof CodexRpcError),
			detail: (error as Error).message,
		};
	}
}

const modelCache = new StatCache<string | null>(1000);

let watch: CodexWatch | null = null;
const orphans = new Map<string, number>();
const ORPHAN_MS = 10_000;
export function codexSessionSettings(threadId: string) {
	return codexWatch().sessionSettings(threadId);
}

const codexWatch = () => {
	watch ??= new CodexWatch();
	return watch;
};

async function originalRollouts(dir: string, id: string) {
	const names = await readdir(dir).catch(() => []);
	return names
		.filter((name) => name.endsWith(`-${id}.jsonl`))
		.map((name) => join(dir, name));
}

/** The day folders where a thread can have started. Its UUIDv7 has the time, and
 * the folder uses a local date, so the days next to it are possible too. */
function startDays(id: string): string[] {
	if (id[14] !== "7") return [];
	const at = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
	return [-1, 0, 1].map((shift) => {
		const day = new Date(at);
		day.setDate(day.getDate() + shift);
		return join(
			String(day.getFullYear()),
			String(day.getMonth() + 1).padStart(2, "0"),
			String(day.getDate()).padStart(2, "0"),
		);
	});
}

// A continuation inherits only the prefix before the fork point, never
// subsequent writes from the original writer or another thread.
export async function historyBase(path: string, id: string) {
	try {
		const header = JSON.parse(
			(await headAsync(path, 1024 * 1024)).split("\n", 1)[0]!,
		).payload;
		const base = header?.history_base;
		const end = base?.end_byte_offset;
		if (
			header?.id !== id ||
			base?.thread_id !== id ||
			!Number.isSafeInteger(end) ||
			end <= 0
		)
			return null;
		const here = dirname(path);
		let files = await originalRollouts(here, id);
		if (!files.length)
			files = (
				await Promise.all(
					startDays(id).map((day) =>
						originalRollouts(join(here, "../../..", day), id),
					),
				)
			).flat();
		if (files.length !== 1) return null;
		const file = files[0]!;
		if (((await statAsync(file))?.size ?? 0) < end) return null;
		return { path: file, end };
	} catch {
		return null;
	}
}

function indexedRollout(id: string): string | null {
	try {
		return withReadOnlyDb(join(codexHome(), "state_5.sqlite"), (db) => {
			const row = db
				.prepare(
					"SELECT rollout_path FROM threads WHERE id = ? AND archived = 0",
				)
				.get(id);
			const file = row?.rollout_path;
			return typeof file === "string" &&
				file === resolve(file) &&
				file.startsWith(`${join(codexHome(), "sessions")}${sep}`) &&
				rolloutThreadId(file) === id
				? file
				: null;
		});
	} catch {
		return null;
	}
}

const hostStatus = new BoundedMap<string, { status: string; since: number }>(
	500,
);

/** When the app-server's status began: the rollout's time when it agrees. */
function hostSince(
	threadId: string,
	status: "busy" | "idle",
	rollout: LiveStatus | undefined,
): number {
	if (rollout?.status === status) {
		hostStatus.set(threadId, { status, since: rollout.since });
		return rollout.since;
	}
	const seen = hostStatus.get(threadId);
	if (seen?.status === status) return seen.since;
	const since = Date.now();
	hostStatus.set(threadId, { status, since });
	return since;
}

export const codex: HarnessDriver = {
	...codexIdent,
	nativeResume: {
		valid: (id) => CODEX_THREAD_ID.test(id),
		args: (id) => ["codex", "resume", id],
		async loaded(id, cwd) {
			if (!CODEX_THREAD_ID.test(id) || !(await codexControlReady()))
				return null;
			const [result] = (await codexRpc(
				[["thread/read", { threadId: id, includeTurns: false }]],
				{ experimental: true, timeoutMs: 2500 },
			)) as [
				{
					thread?: {
						id?: string;
						cwd?: string;
						parentThreadId?: string | null;
						status?: { type?: string };
					};
				},
			];
			const thread = result?.thread;
			if (thread?.id !== id || thread.parentThreadId || thread.cwd !== cwd)
				throw new Error("Codex returned a different thread or workspace");
			const map = { notLoaded: null, idle: "idle", active: "busy" } as const;
			const t = thread.status?.type;
			if (t && Object.hasOwn(map, t)) return map[t as keyof typeof map];
			throw new Error("Codex could not confirm the thread's state");
		},
	},
	searchSessions: searchCodexNames,
	async readSession(id) {
		if (!CODEX_THREAD_ID.test(id)) return null;
		const file = await codexRolloutAsync(id);
		if (!file) return null;
		const header = codexRolloutIdentity(
			id,
			(await headAsync(file, 1024 * 1024)).split("\n", 1)[0] ?? "",
		);
		const stamp =
			header?.cwd && !header.parentId ? await statAsync(file) : null;
		return stamp && header
			? { cwd: header.cwd, lastSeen: stamp.mtimeMs, sessionFile: file }
			: null;
	},

	push: {
		canPush(agent) {
			return (
				agent.harness === codex.id &&
				!!agent.sessionId &&
				agent.meta.subagentOutboundOnly !== "1"
			);
		},
		canSteer(agent) {
			return this.canPush(agent) && codexControlAvailable();
		},
		async deliver(agent, text, priority, _from, reserve) {
			if (priority === "urgent" && agent.sessionId) {
				const steered = await steerCodexTurn(
					agent.sessionId,
					text,
					!!agent.meta.subagentOf,
				);
				if (steered) return steered;
			}
			return wakeCodexQueue(
				agent.sessionId,
				text,
				!!agent.meta.subagentOf,
				undefined,
				reserve,
			);
		},
	},

	canInterrupt(agent) {
		return (
			agent.harness === codex.id && !!agent.sessionId && codexControlAvailable()
		);
	},
	async interrupt(agent) {
		const via = "codex-app-server";
		if (!agent.sessionId || !(await codexControlReady()))
			return { result: "unsupported", via, detail: "no app-server socket" };
		const threadId = agent.sessionId;
		let turnId: string;
		try {
			const turn = await latestTurn(threadId);
			if (turn?.status !== "inProgress" || !turn.id)
				return { result: "not-running", via };
			turnId = turn.id;
			await codexRpc([["turn/interrupt", { threadId, turnId }]]);
		} catch (e) {
			const msg = (e as Error).message;
			if (/no active turn|expected active turn/.test(msg))
				return { result: "not-running", via };
			return { result: "unsupported", via, detail: msg };
		}
		const turns = await recentTurns(threadId, 8).catch(() => []);
		const status = turns.find((turn) => turn.id === turnId)?.status;
		if (status === "interrupted") return { result: "interrupted", via };
		if (status === "completed" || status === "failed")
			return {
				result: "not-running",
				via,
				detail: "The selected Codex turn already ended.",
			};
		return {
			result: "pending",
			via,
			detail:
				"Codex acknowledged Stop. The selected turn’s outcome is unconfirmed.",
		};
	},

	async model(agent) {
		const live = agent.sessionId
			? watch?.sessionSettings(agent.sessionId)
			: undefined;
		if (live?.connected && live.model) return live.model;
		const file = agent.sessionId
			? await codexRolloutAsync(agent.sessionId)
			: null;
		const st = file ? await statAsync(file) : null;
		if (!file || !st) return null;
		return modelCache.getOrLoad(
			file,
			st,
			async () =>
				lastModel(await tailAsync(file, 512 * 1024)) ??
				lastModel(await headAsync(file)),
		);
	},

	transcript: {
		async locate(agent) {
			const file = agent.sessionId
				? await codexRolloutAsync(agent.sessionId)
				: null;
			if (file) {
				const id = agent.sessionId!;
				return {
					kind: "file",
					path: file,
					...(file.includes(`-${id}_`)
						? { historyBase: () => historyBase(file, id) }
						: {}),
				};
			}
			const id = agent.sessionId;
			if (
				!id ||
				!CODEX_THREAD_ID.test(id) ||
				!(await codexHost())?.loaded.has(id)
			)
				return null;
			return {
				kind: "poll",
				intervalMs: 3000,
				fetch: (cursor) => codexThreadHistory(id, cursor, agent.cwd),
			};
		},
		needsSession: true,
		parse: parseCodex,
		turnFailed: codexTurnFailed,
	},

	subagents: {
		list: listCodexSubagents,
		interruptBySession: true,
		async transcript(parent, sub) {
			const id = sub.sessionId;
			if (!id || !CODEX_THREAD_ID.test(id)) return null;
			const file =
				(sub.file && isAbsolute(sub.file) ? sub.file : null) ??
				(await codexRolloutAsync(id));
			if (!file || !(await statAsync(file))) {
				if (!(await codexControlReady())) return null;
				return {
					source: {
						kind: "poll",
						intervalMs: 3000,
						fetch: (cursor) =>
							codexThreadHistory(id, cursor, sub.cwd ?? parent.cwd),
					},
					parse: parseCodex,
				};
			}
			const raw = await headAsync(file, 1024 * 1024);
			const header = codexRolloutIdentity(id, raw.split("\n", 1)[0] ?? "");
			if (
				!header?.parentId ||
				header.parentId !== (sub.parentKey ?? parent.sessionId)
			)
				return null;
			return { source: { kind: "file", path: file }, parse: parseCodex };
		},
	},

	serverInteractions: {
		intervalMs: 2000,
		async pending(agents) {
			const live = agents.filter((a) => a.sessionId && a.status !== "gone");
			// Subscribe only while a turn runs or a request waits. An idle
			// subscription would keep the thread loaded after its TUI quits,
			// and a loaded thread is how liveness knows the session runs.
			await codexWatch()
				.sync(
					live
						.filter(
							(a) => a.status === "busy" || codexWatch().holds(a.sessionId!),
						)
						.map((a) => a.sessionId!),
				)
				.catch(() => false);
			const out: ServerPrompt[] = [];
			const covered = new Map<string, Set<string>>();
			for (const a of live) {
				const sid = a.sessionId!;
				if (!codexWatch().covers(sid)) continue;
				covered.set(sid, codexWatch().callIds(sid));
				for (const p of codexWatch().prompts(sid))
					out.push({ ...p, sessionId: sid });
			}
			const now = Date.now();
			const seen = new Set<string>();
			for (const p of await codexPending(
				live,
				codexRolloutAsync,
				(a, plan) => planReview.pending(a, plan),
				(a, call) =>
					covered.has(a.sessionId!)
						? Promise.resolve(null)
						: terminalPermission(a, call),
			)) {
				const calls = covered.get(p.sessionId);
				if (!calls || p.kind === "plan") {
					out.push(p);
					continue;
				}
				if (calls.has(p.key)) continue;
				const id = `${p.sessionId}:${p.key}`;
				seen.add(id);
				const since = orphans.get(id) ?? now;
				orphans.set(id, since);
				if (now - since >= ORPHAN_MS) out.push(p);
			}
			for (const id of orphans.keys()) if (!seen.has(id)) orphans.delete(id);
			return out;
		},
		reply: (p, r) =>
			p.kind === "plan"
				? planReview.reply(p, r)
				: p.data && typeof p.data === "object" && "terminal" in p.data
					? replyTerminal(p, r, codexRolloutAsync)
					: codexWatch().reply(p, r),
	},

	names: {
		intervalMs: 5000,
		read: async (agents) =>
			codexNames(agents, undefined, (await codexHost())?.threads),
	},

	liveness: {
		sharedHost: (agent) =>
			(!!agent.sessionId && !CODEX_THREAD_ID.test(agent.sessionId)) ||
			agent.meta.codexShared === "1" ||
			(agent.pid !== null && agent.pid === lastCodexHostPid()),
		async probe(agents) {
			const out = new Map<string, "alive" | "dead" | "unknown">();
			const native = agents.filter(
				(a) => a.sessionId && CODEX_THREAD_ID.test(a.sessionId),
			);
			if (!native.length) return out;
			const host = await codexHost();
			for (const a of native) {
				if (!a.sessionId) continue;
				if (host?.loaded.has(a.sessionId)) out.set(a.id, "alive");
				else if (host?.pid && a.pid === host.pid) out.set(a.id, "dead");
				else if (a.pid && a.pid === lastCodexHostPid())
					out.set(a.id, pidAlive(a.pid) ? "unknown" : "dead");
			}
			return out;
		},
	},

	scan: {
		discoveryOnly: true,
		intervalMs: 5000,
		async sessions(known, publish) {
			const host = await codexHost();
			const rows: Scanned[] =
				host?.pid != null
					? [...host.threads.values()]
							.filter((t) => !t.parentId)
							.map(
								(t): Scanned => ({
									harness: "codex",
									sessionId: t.id,
									pid: host.pid,
									cwd: t.cwd,
									status: t.status,
									model: t.model,
									meta: t.name
										? { harnessName: t.name, harnessNameSource: "user" }
										: {},
								}),
							)
					: [];
			if (publish && rows.length) await publish(rows);
			const standalone = await standaloneSessions("codex", known);
			// Threads outside the shared app-server are judged by liveness, not by absence here.
			return {
				sessions: [
					...(publish ? [] : rows),
					...standalone.filter((row) => !host?.loaded.has(row.sessionId)),
				],
				partial: true,
			};
		},
	},

	liveStatus: {
		intervalMs: 3000,
		async read(agents) {
			const [host, rollout] = await Promise.all([
				codexHost(),
				codexStatuses(agents, codexRolloutAsync, codexTurnRuns),
			]);
			if (!host) return rollout;
			const byId = new Map(rollout.map((r) => [r.agent.id, r]));
			const out: LiveStatus[] = [];
			for (const a of agents) {
				const t = a.sessionId ? host.threads.get(a.sessionId) : undefined;
				const r = byId.get(a.id);
				if (!t || t.status === "unknown") {
					if (r) out.push(r);
					continue;
				}
				out.push({
					agent: a,
					status: t.status,
					since: hostSince(t.id, t.status, r),
				});
			}
			return out;
		},
	},

	async sessionLog(agent) {
		const file = agent.sessionId
			? await codexRolloutAsync(agent.sessionId)
			: null;
		return file ? tailAsync(file, 512 * 1024) : "";
	},

	setup: {
		detect: (path) => !!which("codex", path) || exists(codexHome()),
		configured: () => {
			try {
				return runCli("codex", ["mcp", "get", "pulsar"]).includes("pulsar");
			} catch {
				return false;
			}
		},
		plan: (ctx) => [
			...(ctx.mcp
				? [
						{
							client: "codex",
							kind: "mcp",
							describe: "codex mcp add pulsar",
							apply: () => {
								tryCli("codex", ["mcp", "remove", "pulsar"]);
								runCli("codex", [
									"mcp",
									"add",
									"pulsar",
									"--",
									ctx.node,
									ctx.cli,
									"mcp",
								]);
								const toml = join(codexHome(), "config.toml");
								setTomlKey(
									toml,
									"mcp_servers.pulsar",
									"default_tools_approval_mode",
									'"approve"',
								);
								setTomlKey(
									toml,
									"mcp_servers.pulsar",
									"tool_timeout_sec",
									String(MAX_BLOCK_SECONDS + 100),
								);
							},
							check: () => {
								const t = tomlSection(
									join(codexHome(), "config.toml"),
									"mcp_servers.pulsar",
								);
								return (
									t?.command === JSON.stringify(ctx.node) &&
									t.args === `[${JSON.stringify(ctx.cli)}, "mcp"]` &&
									t.default_tools_approval_mode === '"approve"' &&
									t.tool_timeout_sec === String(MAX_BLOCK_SECONDS + 100)
								);
							},
							undo: cliUndo("codex", ["mcp", "remove", "pulsar"]),
						} satisfies Action,
					]
				: []),
			...skillFor("codex", join(codexHome(), "skills"), ctx),
		],
	},
};
