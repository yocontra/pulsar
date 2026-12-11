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

async function fastReadGit(cwd: string): Promise<GitInfo | null> {
	let dir = resolve(cwd);
	for (let depth = 0; depth < 16; depth++) {
		const dotGit = join(dir, ".git");
		try {
			const s = await stat(dotGit);
			if (s.isDirectory()) {
				const headPath = join(dotGit, "HEAD");
				const [headStat, headRaw, configRaw] = await Promise.all([
					stat(headPath),
					readFile(headPath, "utf8"),
					readFile(join(dotGit, "config"), "utf8").catch(() => ""),
				]);
				const trimmed = headRaw.trim();
				if (!trimmed.startsWith("ref: refs/heads/")) return null;
				const branch = trimmed.slice("ref: refs/heads/".length).trim();
				if (!branch) return null;
				if (
					configRaw &&
					(/(?:^|\n)\s*default\s*=/.test(configRaw) ||
						configRaw.includes(`[branch "${branch}"]`))
				) {
					return null;
				}
				const info: GitInfo = {
					project: slug(basename(dir)) || null,
					branch,
					worktree: null,
				};
				remember(cwd, info, headPath, headStat.mtimeMs, {
					common: dotGit,
					top: dir,
				});
				return info;
			}
			return null;
		} catch {}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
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
