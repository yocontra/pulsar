import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { exec, type Lane } from "./exec.ts";

export interface GitInfo {
	project: string | null;
	branch: string | null;
	worktree: string | null;
}

export function slug(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

interface CachedGit {
	info: GitInfo;
	at: number;
	head: string | null;
	headMtime: number;
	repository?: { common: string; top: string };
}

const GIT_CACHE_MS = 120_000;
const MAX_CACHED = 500;
const gitCache = new Map<string, CachedGit>();
const gitPending = new Map<string, Promise<GitInfo>>();

async function headMtime(head: string | null): Promise<number> {
	if (!head) return 0;
	try {
		return (await stat(head)).mtimeMs;
	} catch {
		return -1;
	}
}

export function cachedGitInfo(cwd: string): GitInfo | null {
	return gitCache.get(cwd)?.info ?? null;
}

export async function worktreeIdentity(cwd: string) {
	await gitInfoAsync(cwd);
	const current = gitCache.get(cwd);
	if (
		!current?.repository ||
		!isAbsolute(current.repository.common) ||
		!isAbsolute(current.repository.top) ||
		(await headMtime(current.head)) !== current.headMtime
	)
		return;
	const [common, top, folder] = await Promise.all([
		realpath(current.repository.common).catch(() => null),
		realpath(current.repository.top).catch(() => null),
		realpath(cwd).catch(() => null),
	]);
	return common && top && folder ? { common, top, folder } : undefined;
}

export async function gitInfoAsync(
	cwd: string | null,
	opts: { lane?: Lane; force?: boolean } = {},
): Promise<GitInfo> {
	if (!cwd) return { project: null, branch: null, worktree: null };
	const hit = gitCache.get(cwd);
	if (
		hit &&
		!opts.force &&
		Date.now() - hit.at < GIT_CACHE_MS &&
		(await headMtime(hit.head)) === hit.headMtime
	)
		return hit.info;
	let p = gitPending.get(cwd);
	if (!p) {
		p = readGit(cwd, opts.lane ?? "background").finally(() =>
			gitPending.delete(cwd),
		);
		gitPending.set(cwd, p);
	}
	return p;
}

interface GitDirs {
	/** The folder that holds HEAD: different from `common` in a linked worktree. */
	gitDir: string;
	common: string;
	top: string;
}

/** Finds the repository of `cwd` from its files. Null: ask Git. */
async function findGitDirs(cwd: string): Promise<GitDirs | null> {
	// Git reports real paths, and names the project after them.
	let dir = await realpath(cwd).catch(() => null);
	for (let depth = 0; dir && depth < 16; depth++) {
		const dotGit = join(dir, ".git");
		const s = await stat(dotGit).catch(() => null);
		if (s?.isDirectory()) return { gitDir: dotGit, common: dotGit, top: dir };
		if (s) {
			const link = /^gitdir: (.+)$/.exec(
				(await readFile(dotGit, "utf8")).trim(),
			)?.[1];
			if (!link) return null;
			const gitDir = await realpath(resolve(dir, link));
			// A submodule has no commondir file. Let Git name it.
			const common = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
			return {
				gitDir,
				common: await realpath(resolve(gitDir, common)),
				top: dir,
			};
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

const BRANCH_KEYS = new Set(["remote", "merge", "rebase", "vscode-merge-base"]);

/**
 * True when this repository's config cannot give `branch` a push target with a
 * different name, so the local name is the answer. Anything unusual is false.
 */
function pushesToSameName(config: string, branch: string): boolean {
	let section = "";
	for (const raw of config.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		if (line.startsWith("[")) {
			const head = /^\[([\w.-]+)(?: "((?:[^"\\]|\\.)*)")?\]$/.exec(line);
			if (!head) return false;
			const kind = head[1]!.toLowerCase();
			if (/^(?:include|includeif|push|extensions)$/.test(kind)) return false;
			if (kind.startsWith("branch.") || kind.startsWith("remote."))
				return false;
			section =
				kind === "remote"
					? "remote"
					: kind === "branch" && head[2] === branch
						? "branch"
						: kind === "core"
							? "core"
							: "";
			continue;
		}
		if (!section) continue;
		const pair = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
		if (!pair) return false;
		const key = pair[1]!.toLowerCase();
		const value = pair[2]!;
		if (section === "core") {
			if (key === "worktree" || (key === "bare" && value !== "false"))
				return false;
		} else if (section === "remote") {
			if (key === "push" || key === "pushdefault" || key === "mirror")
				return false;
			if (
				key === "fetch" &&
				!/^\+?refs\/heads\/(\S+):refs\/remotes\/[^/\s]+\/\1$/.test(value)
			)
				return false;
		} else if (
			!BRANCH_KEYS.has(key) ||
			(key === "merge" && value !== `refs/heads/${branch}`) ||
			(key === "remote" && !/^[\w.-]+$/.test(value))
		)
			return false;
	}
	return true;
}

/** Reads the identity from the repository's files, which starts no process. */
async function fastReadGit(cwd: string): Promise<GitInfo | null> {
	try {
		const dirs = await findGitDirs(cwd);
		if (!dirs) return null;
		const { gitDir, common, top } = dirs;
		const headPath = join(gitDir, "HEAD");
		const [headStat, headRaw, config] = await Promise.all([
			stat(headPath),
			readFile(headPath, "utf8"),
			readFile(join(common, "config"), "utf8"),
		]);
		const branch = /^ref: refs\/heads\/(\S+)$/.exec(headRaw.trim())?.[1];
		if (!branch || !pushesToSameName(config, branch)) return null;
		const root = basename(common) === ".git" ? dirname(common) : common;
		const info: GitInfo = {
			project: slug(basename(root)) || null,
			branch,
			worktree: gitDir === common ? null : slug(basename(top)) || null,
		};
		remember(cwd, info, headPath, headStat.mtimeMs, { common, top });
		return info;
	} catch {
		return null;
	}
}

async function readGit(cwd: string, lane: Lane): Promise<GitInfo> {
	const fast = await fastReadGit(cwd);
	if (fast) return fast;
	const git = (args: string[]) =>
		exec("git", ["-C", cwd, ...args], { lane, timeoutMs: 4000 });
	const [dirs, sym] = await Promise.all([
		git([
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
			"--git-dir",
			"--show-toplevel",
		]),
		git(["symbolic-ref", "--short", "-q", "HEAD"]),
	]);
	const previous = gitCache.get(cwd);
	if (!dirs.ok) {
		if (dirs.timedOut && previous) return previous.info;
		const info = {
			project: slug(basename(resolve(cwd))) || null,
			branch: null,
			worktree: null,
		};
		if (!dirs.timedOut) remember(cwd, info, null, 0);
		return info;
	}
	const [common = "", gitDir = "", top = ""] = dirs.stdout.trim().split("\n");
	const local = sym.ok ? sym.stdout.trim() || null : null;
	let branch = local;
	if (local) {
		const push = await git([
			"rev-parse",
			"--abbrev-ref",
			"--symbolic-full-name",
			"@{push}",
		]);
		const ref = push.ok ? push.stdout.trim() : "";
		const slash = ref.indexOf("/");
		if (slash > 0) branch = ref.slice(slash + 1) || local;
		else if (push.timedOut && previous) branch = previous.info.branch;
	} else if (sym.timedOut && previous) branch = previous.info.branch;
	const root = basename(common) === ".git" ? dirname(common) : common;
	const worktree =
		gitDir && gitDir !== common && top ? slug(basename(top)) || null : null;
	const info = { project: slug(basename(root)) || null, branch, worktree };
	const head = gitDir ? join(gitDir, "HEAD") : null;
	remember(cwd, info, head, await headMtime(head), { common, top });
	return info;
}

function remember(
	cwd: string,
	info: GitInfo,
	head: string | null,
	mtime: number,
	repository?: CachedGit["repository"],
) {
	gitCache.delete(cwd);
	gitCache.set(cwd, {
		info,
		at: Date.now(),
		head,
		headMtime: mtime,
		repository,
	});
	if (gitCache.size > MAX_CACHED) {
		const oldest = gitCache.keys().next().value;
		if (oldest !== undefined) gitCache.delete(oldest);
	}
}
