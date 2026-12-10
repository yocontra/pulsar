/**
 * Lock-free Git turn checkpoints, file rewind, and SQLite commit attribution (`git why`).
 *
 * Uses temporary `GIT_INDEX_FILE` paths in `os.tmpdir()` and `GIT_CONFIG_GLOBAL=/dev/null`
 * so capturing or rewinding checkpoints never contends with `.git/index.lock` or modifies
 * user `.git/index` / repository working files beyond explicit restores.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { exec, type Lane } from "../exec.ts";
import type { CommitAttribution, TurnCheckpoint } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";
import { BoundedMap } from "../util.ts";

const MAX_CHECKPOINTS_PER_AGENT = 30;
const MAX_REV_LIST = 10;

const GIT_ENV: NodeJS.ProcessEnv = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "Pulsar Checkpoint",
	GIT_AUTHOR_EMAIL: "pulsar@local",
	GIT_COMMITTER_NAME: "Pulsar Checkpoint",
	GIT_COMMITTER_EMAIL: "pulsar@local",
};

function sanitizeSegment(raw: string): string {
	return (
		raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "agent"
	);
}

function insideRoot(root: string, relPath: string): string | null {
	const candidate = resolve(root, relPath);
	if (candidate === root) return null;
	if (!candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
		return null;
	}
	return candidate;
}

async function safeDeleteTarget(
	realRoot: string,
	relPath: string,
): Promise<string | null> {
	const abs = insideRoot(realRoot, relPath);
	if (!abs) return null;
	const existingParent = await realpath(dirname(abs)).catch(() => null);
	if (
		!existingParent ||
		(existingParent !== realRoot &&
			!existingParent.startsWith(`${realRoot}${sep}`))
	) {
		return null;
	}
	return abs;
}

async function git(
	cwd: string,
	args: string[],
	opts: { env?: NodeJS.ProcessEnv; lane?: Lane } = {},
) {
	return exec("git", ["-C", cwd, ...args], {
		cwd,
		lane: opts.lane ?? "background",
		timeoutMs: 15_000,
		maxBuffer: 2 * 1024 * 1024,
		env: { ...GIT_ENV, ...opts.env },
	});
}

async function withTempIndex<T>(
	fn: (indexFile: string) => Promise<T>,
): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "pulsar-cp-"));
	try {
		return await fn(join(dir, "index"));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function resolveRepoRoot(
	cwd: string,
	lane: Lane,
): Promise<string | null> {
	const res = await git(cwd, ["rev-parse", "--show-toplevel"], { lane });
	if (!res.ok) return null;
	const raw = res.stdout.trim();
	if (!raw || !isAbsolute(raw)) return null;
	return realpath(raw).catch(() => raw);
}

async function resolveHead(
	repoRoot: string,
	lane: Lane,
): Promise<string | undefined> {
	const res = await git(repoRoot, ["rev-parse", "--verify", "HEAD"], { lane });
	const sha = res.stdout.trim();
	return res.ok && /^[0-9a-f]{7,64}$/.test(sha) ? sha : undefined;
}

async function captureTree(
	repoRoot: string,
	headSha: string | undefined,
	lane: Lane,
): Promise<string | null> {
	return withTempIndex(async (indexFile) => {
		const env = { GIT_INDEX_FILE: indexFile };
		if (headSha) {
			const rd = await git(repoRoot, ["read-tree", headSha], { env, lane });
			if (!rd.ok) return null;
		}
		const add = await git(repoRoot, ["add", "-A"], { env, lane });
		if (!add.ok) return null;
		const wt = await git(repoRoot, ["write-tree"], { env, lane });
		if (!wt.ok) return null;
		const tree = wt.stdout.trim();
		return /^[0-9a-f]{7,64}$/.test(tree) ? tree : null;
	});
}

async function countFilesChanged(
	repoRoot: string,
	baseSha: string | undefined,
	treeSha: string,
	lane: Lane,
): Promise<number> {
	const res = baseSha
		? await git(
				repoRoot,
				["diff-tree", "--no-commit-id", "--name-only", "-r", baseSha, treeSha],
				{ lane },
			)
		: await git(repoRoot, ["ls-tree", "-r", "--name-only", treeSha], { lane });
	if (!res.ok) return 0;
	const lines = res.stdout
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.length;
}

export class CheckpointService {
	private readonly store: Store;
	private readonly lastHeadByAgent = new BoundedMap<string, string>(500);
	private readonly inFlight = new Map<string, number>();

	constructor(store: Store) {
		this.store = store;
	}

	/** Records an agent's current HEAD before a turn starts mutating the repo. */
	async observeBusy(agent: Agent): Promise<void> {
		if (!agent.cwd || agent.meta.subagentOf) return;
		if (this.lastHeadByAgent.has(agent.id)) return;
		const repoRoot = await resolveRepoRoot(agent.cwd, "background");
		if (!repoRoot) return;
		const head = await resolveHead(repoRoot, "background");
		if (head) this.lastHeadByAgent.set(agent.id, `${repoRoot}\0${head}`);
	}

	/** Creates a lock-free Git checkpoint ref + SQLite row. Returns null when not in a Git repo (unless strict). */
	async createCheckpoint(
		agent: Agent,
		opts: {
			label?: string;
			turnId?: string;
			eventId?: string;
			dedupe?: boolean;
			strict?: boolean;
			lane?: Lane;
		} = {},
	): Promise<TurnCheckpoint | null> {
		const lane = opts.lane ?? "background";
		if (!agent.cwd) {
			if (opts.strict)
				throw new RpcError(
					"bad_request",
					`Agent ${agent.name} has no workspace folder.`,
				);
			return null;
		}
		if ((this.inFlight.get(agent.id) ?? 0) > 0 && !opts.strict) return null;
		this.inFlight.set(agent.id, (this.inFlight.get(agent.id) ?? 0) + 1);
		try {
			const repoRoot = await resolveRepoRoot(agent.cwd, lane);
			if (!repoRoot) {
				if (opts.strict)
					throw new RpcError(
						"bad_request",
						`Workspace "${agent.cwd}" is not inside a Git repository.`,
					);
				return null;
			}
			const headSha = await resolveHead(repoRoot, lane);
			const treeSha = await captureTree(repoRoot, headSha, lane);
			if (!treeSha) {
				if (opts.strict)
					throw new RpcError(
						"internal",
						`Failed to capture Git tree in "${repoRoot}".`,
					);
				return null;
			}
			if (opts.dedupe) {
				const latest = this.store.listCheckpoints(agent.id, 1)[0];
				if (
					latest &&
					latest.repoRoot === repoRoot &&
					latest.treeSha === treeSha &&
					latest.headSha === headSha
				) {
					return latest;
				}
			}
			const filesChanged = await countFilesChanged(
				repoRoot,
				headSha,
				treeSha,
				lane,
			);
			const id = `cp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
			const msg = `pulsar checkpoint ${id} (${agent.name})${opts.label ? `: ${opts.label}` : ""}`;
			const commitArgs = ["commit-tree", treeSha];
			if (headSha) commitArgs.push("-p", headSha);
			commitArgs.push("-m", msg);
			const commitRes = await git(repoRoot, commitArgs, { lane });
			if (!commitRes.ok) {
				if (opts.strict)
					throw new RpcError(
						"internal",
						`Failed to create checkpoint commit: ${commitRes.error ?? commitRes.stderr ?? "git error"}`,
					);
				return null;
			}
			const commitSha = commitRes.stdout.trim();
			const ref = `refs/pulsar/checkpoints/${sanitizeSegment(agent.id)}/${id}`;
			const upd = await git(repoRoot, ["update-ref", ref, commitSha], { lane });
			if (!upd.ok) {
				if (opts.strict)
					throw new RpcError(
						"internal",
						`Failed to store checkpoint ref: ${upd.error ?? upd.stderr ?? "git error"}`,
					);
				return null;
			}
			const cp: TurnCheckpoint & { cwd: string } = {
				id,
				agentId: agent.id,
				agentName: agent.name,
				cwd: agent.cwd,
				repoRoot,
				...(opts.turnId ? { turnId: opts.turnId } : {}),
				...(opts.eventId ? { eventId: opts.eventId } : {}),
				...(opts.label ? { label: opts.label } : {}),
				ref,
				commitSha,
				treeSha,
				...(headSha ? { headSha } : {}),
				filesChanged,
				createdAt: Date.now(),
			};
			this.store.saveCheckpoint(cp);
			const pruned = this.store.pruneCheckpoints(
				agent.id,
				MAX_CHECKPOINTS_PER_AGENT,
			);
			for (const old of pruned) {
				await git(old.repoRoot, ["update-ref", "-d", old.ref], { lane }).catch(
					() => {},
				);
			}
			return {
				id: cp.id,
				agentId: cp.agentId,
				agentName: cp.agentName,
				repoRoot: cp.repoRoot,
				...(cp.turnId ? { turnId: cp.turnId } : {}),
				...(cp.eventId ? { eventId: cp.eventId } : {}),
				...(cp.label ? { label: cp.label } : {}),
				ref: cp.ref,
				commitSha: cp.commitSha,
				treeSha: cp.treeSha,
				...(cp.headSha ? { headSha: cp.headSha } : {}),
				filesChanged: cp.filesChanged,
				createdAt: cp.createdAt,
			};
		} finally {
			const next = (this.inFlight.get(agent.id) ?? 1) - 1;
			if (next <= 0) this.inFlight.delete(agent.id);
			else this.inFlight.set(agent.id, next);
		}
	}

	/** Rewinds tracked/untracked workspace files to `idOrRef`, saving an automatic safety backup first. */
	async restoreCheckpoint(
		agent: Agent,
		idOrRef: string,
	): Promise<{
		checkpoint: TurnCheckpoint;
		backupCheckpoint: TurnCheckpoint | null;
		filesRestored: number;
	}> {
		const target = this.store.getCheckpoint(idOrRef, agent.id);
		if (!target) {
			throw new RpcError(
				"not_found",
				`Checkpoint "${idOrRef}" not found for agent ${agent.name}.`,
			);
		}
		if (!agent.cwd) {
			throw new RpcError(
				"bad_request",
				`Agent ${agent.name} has no workspace folder.`,
			);
		}
		const lane: Lane = "user";
		const repoRoot = await resolveRepoRoot(agent.cwd, lane);
		if (!repoRoot || repoRoot !== target.repoRoot) {
			throw new RpcError(
				"bad_request",
				`Checkpoint belongs to repo "${target.repoRoot}", not "${repoRoot ?? agent.cwd}".`,
			);
		}
		// Always save a reversible backup snapshot before modifying working files.
		const backupCheckpoint = await this.createCheckpoint(agent, {
			label: `pre-restore backup (before ${target.id})`,
			dedupe: false,
			strict: true,
			lane,
		});
		const headSha = await resolveHead(repoRoot, lane);
		const currentTree = await captureTree(repoRoot, headSha, lane);
		if (!currentTree) {
			throw new RpcError(
				"internal",
				`Failed to snapshot current working tree in "${repoRoot}".`,
			);
		}
		let filesRestored = 0;
		if (currentTree !== target.treeSha) {
			filesRestored = await this.applyTreeDiff(
				repoRoot,
				currentTree,
				target.treeSha,
				lane,
			);
		}
		return { checkpoint: target, backupCheckpoint, filesRestored };
	}

	/** Applies a checkpoint tree snapshot into any clean target worktree folder (used by fork from checkpoint). */
	async applyCheckpointToWorktree(
		worktreePath: string,
		idOrRef: string,
		agentId?: string,
	): Promise<TurnCheckpoint> {
		const target = this.store.getCheckpoint(idOrRef, agentId);
		if (!target) {
			throw new RpcError("not_found", `Checkpoint "${idOrRef}" not found.`);
		}
		const lane: Lane = "user";
		const root = await resolveRepoRoot(worktreePath, lane);
		if (!root) {
			throw new RpcError(
				"bad_request",
				`Worktree "${worktreePath}" is not a valid Git checkout.`,
			);
		}
		const headSha = await resolveHead(root, lane);
		await this.applyTreeDiff(root, headSha, target.treeSha, lane);
		return target;
	}

	private async applyTreeDiff(
		repoRoot: string,
		currentTreeOrHead: string | undefined,
		targetTree: string,
		lane: Lane,
	): Promise<number> {
		let total = 0;
		if (currentTreeOrHead) {
			const changed = await git(
				repoRoot,
				[
					"diff-tree",
					"--no-commit-id",
					"--name-only",
					"-r",
					currentTreeOrHead,
					targetTree,
				],
				{ lane },
			);
			if (changed.ok) {
				total = changed.stdout
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean).length;
			}
			// Files present now that did not exist in targetTree must be removed.
			const added = await git(
				repoRoot,
				[
					"diff-tree",
					"--no-commit-id",
					"--name-only",
					"--diff-filter=A",
					"-r",
					targetTree,
					currentTreeOrHead,
				],
				{ lane },
			);
			if (added.ok) {
				const realRoot = await realpath(repoRoot).catch(() => repoRoot);
				const extras = added.stdout
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean);
				for (const rel of extras) {
					const abs = await safeDeleteTarget(realRoot, rel);
					if (abs) await rm(abs, { recursive: true, force: true });
				}
			}
		}
		await withTempIndex(async (indexFile) => {
			const env = { GIT_INDEX_FILE: indexFile };
			const rd = await git(repoRoot, ["read-tree", targetTree], { env, lane });
			if (!rd.ok) {
				throw new RpcError(
					"internal",
					`Failed to read checkpoint tree: ${rd.error ?? rd.stderr ?? "git error"}`,
				);
			}
			const co = await git(repoRoot, ["checkout-index", "-a", "-f"], {
				env: { ...env, GIT_WORK_TREE: repoRoot },
				lane,
			});
			if (!co.ok) {
				throw new RpcError(
					"internal",
					`Failed to materialize checkpoint files: ${co.error ?? co.stderr ?? "git error"}`,
				);
			}
		});
		return total;
	}

	/** Attributes any commits made since `prevHead` by an agent turn. */
	async syncCommitAttributions(
		agent: Agent,
		opts: { turnId?: string; eventId?: string; summary?: string } = {},
	): Promise<CommitAttribution[]> {
		if (!agent.cwd || agent.meta.subagentOf) return [];
		const repoRoot = await resolveRepoRoot(agent.cwd, "background");
		if (!repoRoot) return [];
		const head = await resolveHead(repoRoot, "background");
		if (!head) return [];
		const prevEntry = this.lastHeadByAgent.get(agent.id);
		this.lastHeadByAgent.set(agent.id, `${repoRoot}\0${head}`);
		if (!prevEntry) return [];
		const [prevRoot, prevHead] = prevEntry.split("\0");
		if (prevRoot !== repoRoot || !prevHead || prevHead === head) return [];
		const list = await git(
			repoRoot,
			["rev-list", `--max-count=${MAX_REV_LIST}`, `${prevHead}..${head}`],
			{ lane: "background" },
		);
		if (!list.ok) return [];
		const shas = list.stdout
			.split("\n")
			.map((l) => l.trim())
			.filter((s) => /^[0-9a-f]{7,64}$/.test(s));
		const recorded: CommitAttribution[] = [];
		const now = Date.now();
		for (const sha of shas) {
			const subj = await git(repoRoot, ["show", "-s", "--format=%s", sha], {
				lane: "background",
			});
			const commitMsg = subj.ok ? subj.stdout.trim() : "";
			const attr: CommitAttribution = {
				sha,
				shortSha: sha.slice(0, 8),
				repoRoot,
				agentId: agent.id,
				agentName: agent.name,
				harness: agent.harness,
				machine: agent.machine ?? "",
				...(agent.branch ? { branch: agent.branch } : {}),
				...(opts.turnId ? { turnId: opts.turnId } : {}),
				...(opts.eventId ? { eventId: opts.eventId } : {}),
				...(commitMsg || opts.summary
					? { summary: commitMsg || opts.summary }
					: {}),
				recordedAt: now,
			};
			this.store.recordCommitAttribution(attr);
			recorded.push(attr);
		}
		return recorded;
	}

	/** Immediately attributes a commit SHA triggered via `GitOps.commit`. */
	async recordExplicitCommit(
		agent: Agent,
		sha: string,
		summary?: string,
	): Promise<void> {
		if (!agent.cwd || !/^[0-9a-f]{7,64}$/.test(sha)) return;
		const repoRoot = await resolveRepoRoot(agent.cwd, "user");
		if (!repoRoot) return;
		const fullSha =
			sha.length < 40 ? ((await resolveHead(repoRoot, "user")) ?? sha) : sha;
		this.lastHeadByAgent.set(agent.id, `${repoRoot}\0${fullSha}`);
		this.store.recordCommitAttribution({
			sha: fullSha,
			repoRoot,
			agentId: agent.id,
			agentName: agent.name,
			harness: agent.harness,
			machine: agent.machine ?? "",
			...(agent.branch ? { branch: agent.branch } : {}),
			...(summary ? { summary } : {}),
			recordedAt: Date.now(),
		});
	}
}
