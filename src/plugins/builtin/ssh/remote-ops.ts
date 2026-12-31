import { createHash } from "node:crypto";
import { posix } from "node:path";
import type {
	ChangedFile,
	ChangeStatus,
	ChangesMode,
	ChangesSummary,
	FileContent,
	FileDiff,
	FileEntry,
	FileHit,
	FileSearch,
	FileTree,
} from "../../../http/wire/workspace.ts";
import {
	buildSshArgs,
	type SshHostConfig,
	type SshRunner,
	type SshStreamHandle,
	shellQuotePosix,
	validateRemotePath,
} from "./control-master.ts";

const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_TREE_ENTRIES = 500;
const DEFAULT_MAX_SEARCH_HITS = 200;
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const SESSION_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface RemoteSessionInfo {
	readonly id: string;
	readonly name: string;
	readonly windows: number;
	readonly attached: boolean;
	readonly createdAt: number;
	readonly cwd?: string;
}

export interface RemoteOpsOptions {
	readonly controlDir?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export function validateSessionName(raw: string): string {
	if (!raw || !SESSION_NAME_RE.test(raw)) {
		throw new Error(
			`invalid tmux session name "${raw}": use letters, digits, ".", "_", or "-"`,
		);
	}
	return raw;
}

function normalizeRoot(rootPath: string): string {
	const root = posix.normalize(validateRemotePath(rootPath));
	return root.length > 1 ? root.replace(/\/$/, "") : root;
}

/** Resolve a relative or nested path safely within `rootPath` without escaping it. */
export function resolveRemoteUnderRoot(rootPath: string, rel: string): string {
	const safeRoot = normalizeRoot(rootPath);
	const inside = safeRoot === "/" ? "/" : `${safeRoot}/`;
	if (!rel || rel === "." || rel === "/") return safeRoot;
	const safeRel = validateRemotePath(rel);
	if (posix.isAbsolute(safeRel)) {
		const norm = posix.normalize(safeRel);
		if (norm === safeRoot || norm.startsWith(inside)) return norm;
		throw new Error(`remote path "${rel}" escapes root "${rootPath}"`);
	}
	const joined = posix.normalize(posix.join(safeRoot, safeRel));
	if (safeRoot === ".") {
		if (
			posix.isAbsolute(joined) ||
			joined === ".." ||
			joined.startsWith("../")
		) {
			throw new Error(`remote path "${rel}" escapes root "${rootPath}"`);
		}
		return joined;
	}
	if (joined !== safeRoot && !joined.startsWith(inside)) {
		throw new Error(`remote path "${rel}" escapes root "${rootPath}"`);
	}
	return joined;
}

async function execRemote(
	runner: SshRunner,
	host: SshHostConfig,
	remoteCommand: string,
	opts: RemoteOpsOptions & { maxOutputBytes?: number } = {},
) {
	const args = buildSshArgs(host, remoteCommand, {
		controlDir: opts.controlDir,
		disablePty: true,
	});
	return runner.exec({
		bin: "ssh",
		args,
		timeoutMs: opts.timeoutMs,
		maxOutputBytes: opts.maxOutputBytes,
		signal: opts.signal,
	});
}

/** List tmux sessions on the remote host. */
export async function listRemoteSessions(
	runner: SshRunner,
	host: SshHostConfig,
	opts: RemoteOpsOptions = {},
): Promise<RemoteSessionInfo[]> {
	const fmt =
		"#{session_id}\t#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}\t#{pane_current_path}";
	// Without -u and a UTF-8 locale, tmux prints each tab as "_".
	const cmd = `tmux -u list-sessions -F ${shellQuotePosix(fmt)} 2>/dev/null || true`;
	const res = await execRemote(runner, host, cmd, opts);
	if (res.code !== 0 || !res.stdout.trim()) return [];
	const sessions: RemoteSessionInfo[] = [];
	for (const line of res.stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const [id, name, windowsStr, attachedStr, createdStr, cwd] =
			line.split("\t");
		if (!name) continue;
		sessions.push({
			id: id || name,
			name,
			windows: Number.parseInt(windowsStr ?? "1", 10) || 1,
			attached: Number(attachedStr) > 0,
			createdAt: (Number.parseInt(createdStr ?? "0", 10) || 0) * 1000,
			...(cwd ? { cwd } : {}),
		});
	}
	return sessions;
}

/** Launch a detached tmux session on the remote host. */
export async function launchRemoteSession(
	runner: SshRunner,
	host: SshHostConfig,
	input: {
		sessionName: string;
		cwd?: string;
		command?: string;
	},
	opts: RemoteOpsOptions = {},
): Promise<{ ok: boolean; sessionName: string; error?: string }> {
	const sessionName = validateSessionName(input.sessionName);
	const parts = [
		"tmux",
		"new-session",
		"-d",
		"-s",
		shellQuotePosix(sessionName),
	];
	if (input.cwd) {
		parts.push("-c", shellQuotePosix(validateRemotePath(input.cwd)));
	}
	if (input.command) {
		if (input.command.includes("\0")) {
			throw new Error("session command must not contain null bytes");
		}
		parts.push(shellQuotePosix(input.command));
	}
	const res = await execRemote(runner, host, parts.join(" "), opts);
	if (res.code !== 0) {
		return {
			ok: false,
			sessionName,
			error: res.stderr.trim() || `tmux exited with ${res.code}`,
		};
	}
	return { ok: true, sessionName };
}

/** List directory entries on the remote host, bounded and traversal-safe. */
export async function listRemoteFiles(
	runner: SshRunner,
	host: SshHostConfig,
	rootPath: string,
	subPath = "",
	opts: RemoteOpsOptions & { agent?: string; limit?: number } = {},
): Promise<FileTree> {
	const agent = opts.agent ?? `ssh:${host.id}`;
	const limit = Math.max(
		1,
		Math.min(opts.limit ?? DEFAULT_MAX_TREE_ENTRIES, 2000),
	);
	let targetDir: string;
	try {
		targetDir = resolveRemoteUnderRoot(rootPath, subPath);
	} catch (err) {
		return {
			agent,
			path: subPath,
			available: false,
			reason: err instanceof Error ? err.message : String(err),
			entries: [],
		};
	}
	const qDir = shellQuotePosix(targetDir);
	// Print "d\tname" or "f\tname" using POSIX-friendly ls/test loop without relying on GNU find -printf.
	const cmd = `cd ${qDir} && for p in * .[!.]* ..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; if [ -d "$p" ]; then printf 'd\\t%s\\n' "$p"; else printf 'f\\t%s\\n' "$p"; fi; done | head -n ${limit + 1}`;
	const res = await execRemote(runner, host, cmd, opts);
	if (res.code !== 0) {
		return {
			agent,
			path: subPath,
			available: false,
			reason: res.stderr.trim() || `ssh exited with ${res.code}`,
			entries: [],
		};
	}
	const relPrefix = posix.relative(normalizeRoot(rootPath), targetDir);
	const entries: FileEntry[] = [];
	const lines = res.stdout.split(/\r?\n/).filter(Boolean);
	const truncated = lines.length > limit;
	for (const line of lines.slice(0, limit)) {
		const tab = line.indexOf("\t");
		if (tab < 0) continue;
		const typeFlag = line.slice(0, tab);
		const name = line.slice(tab + 1);
		if (!name || name === "." || name === "..") continue;
		entries.push({
			name,
			path: relPrefix ? `${relPrefix}/${name}` : name,
			kind: typeFlag === "d" ? "dir" : "file",
		});
	}
	entries.sort((a, b) =>
		a.kind === b.kind
			? a.name.localeCompare(b.name)
			: a.kind === "dir"
				? -1
				: 1,
	);
	return {
		agent,
		path: subPath,
		available: true,
		entries,
		...(truncated ? { truncated: true } : {}),
	};
}

/** Read a bounded file from the remote host. */
export async function readRemoteFile(
	runner: SshRunner,
	host: SshHostConfig,
	rootPath: string,
	filePath: string,
	opts: RemoteOpsOptions & { agent?: string; maxBytes?: number } = {},
): Promise<FileContent> {
	const agent = opts.agent ?? `ssh:${host.id}`;
	const maxBytes = Math.max(
		1,
		Math.min(opts.maxBytes ?? DEFAULT_MAX_FILE_BYTES, 2 * 1024 * 1024),
	);
	let targetFile: string;
	try {
		targetFile = resolveRemoteUnderRoot(rootPath, filePath);
	} catch (err) {
		return {
			agent,
			path: filePath,
			available: false,
			reason: err instanceof Error ? err.message : String(err),
		};
	}
	const cmd = `head -c ${maxBytes + 1} -- ${shellQuotePosix(targetFile)}`;
	const res = await execRemote(runner, host, cmd, {
		...opts,
		maxOutputBytes: maxBytes + 64,
	});
	if (res.code !== 0) {
		return {
			agent,
			path: filePath,
			available: false,
			reason: res.stderr.trim() || `ssh exited with ${res.code}`,
		};
	}
	const buf = Buffer.from(res.stdout, "utf8");
	const truncated = buf.length > maxBytes || Boolean(res.truncated);
	const body = truncated ? buf.subarray(0, maxBytes) : buf;
	if (body.includes(0)) {
		return {
			agent,
			path: filePath,
			available: true,
			kind: "binary",
			size: body.length,
			truncated,
		};
	}
	const text = body.toString("utf8");
	const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
	return {
		agent,
		path: filePath,
		available: true,
		kind: "text",
		size: body.length,
		text,
		hash,
		...(truncated ? { truncated: true } : {}),
	};
}

/** Search files under `rootPath` on the remote host safely. */
export async function searchRemoteFiles(
	runner: SshRunner,
	host: SshHostConfig,
	rootPath: string,
	query: string,
	opts: RemoteOpsOptions & { agent?: string; limit?: number } = {},
): Promise<FileSearch> {
	const agent = opts.agent ?? `ssh:${host.id}`;
	const limit = Math.max(
		1,
		Math.min(opts.limit ?? DEFAULT_MAX_SEARCH_HITS, 1000),
	);
	let safeRoot: string;
	try {
		safeRoot = posix.normalize(validateRemotePath(rootPath));
		if (query.includes("\0") || query.includes("\n") || query.includes("\r")) {
			throw new Error("search query must not contain control characters");
		}
	} catch (err) {
		return {
			agent,
			available: false,
			reason: err instanceof Error ? err.message : String(err),
			items: [],
		};
	}
	const qRoot = shellQuotePosix(safeRoot);
	const safePattern = query.trim();
	const cmd = safePattern
		? `cd ${qRoot} && (git ls-files 2>/dev/null || find . -maxdepth 5 -type f -not -path '*/.git/*') | grep -i -F -- ${shellQuotePosix(safePattern)} | head -n ${limit + 1}`
		: `cd ${qRoot} && (git ls-files 2>/dev/null || find . -maxdepth 4 -type f -not -path '*/.git/*') | head -n ${limit + 1}`;
	const res = await execRemote(runner, host, cmd, opts);
	if (res.code !== 0) {
		return {
			agent,
			available: false,
			reason: res.stderr.trim() || `ssh exited with ${res.code}`,
			items: [],
		};
	}
	const lines = res.stdout
		.split(/\r?\n/)
		.map((l) => l.trim().replace(/^\.\//, ""))
		.filter(Boolean);
	const truncated = lines.length > limit;
	const items: FileHit[] = lines.slice(0, limit).map((p) => ({
		path: p,
		kind: "file",
	}));
	return {
		agent,
		available: true,
		items,
		...(truncated ? { truncated: true } : {}),
	};
}

function mapPorcelainStatus(xy: string): ChangeStatus {
	if (xy === "??") return "untracked";
	if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflicted";
	if (xy.includes("R")) return "renamed";
	if (xy.includes("C")) return "copied";
	if (xy.includes("D")) return "deleted";
	if (xy.includes("A")) return "added";
	if (xy.includes("T")) return "typechange";
	return "modified";
}

/** Goes to the top folder of the repo, because git status prints paths from there. */
const enterRepo = (cwd: string) =>
	`top=$(git -C ${shellQuotePosix(cwd)} rev-parse --show-toplevel) && cd "$top" || exit`;

/** Sets $ref and $mb: the base branch, in the order of the local reader, and the merge base. */
const FIND_BASE = `for r in "$(git symbolic-ref -q refs/remotes/origin/HEAD)" refs/remotes/origin/main refs/remotes/origin/master refs/heads/main refs/heads/master
do if [ -n "$r" ] && git rev-parse -q --verify "$r^{commit}" >/dev/null; then ref=$r; break; fi; done
[ -n "$ref" ] && mb=$(git merge-base HEAD "$ref" 2>/dev/null)`;

const inSh = (lines: string[]) => `sh -c ${shellQuotePosix(lines.join("\n"))}`;

/** Run `git status --porcelain=v1 -b` over SSH and map to Pulsar `ChangesSummary`. */
export async function gitStatus(
	runner: SshRunner,
	host: SshHostConfig,
	cwd: string,
	opts: RemoteOpsOptions & { agent?: string; mode?: ChangesMode } = {},
): Promise<ChangesSummary> {
	const agent = opts.agent ?? `ssh:${host.id}`;
	const mode: ChangesMode = opts.mode ?? "worktree";
	const safeCwd = validateRemotePath(cwd);
	const cmd = inSh([
		enterRepo(safeCwd),
		"head=$(git rev-parse -q --verify HEAD); ref=; mb=; counts=",
		...(mode === "base"
			? [
					FIND_BASE,
					'[ -n "$mb" ] && counts=$(git rev-list --left-right --count "$ref...HEAD")',
				]
			: []),
		`printf '%s\\0' "$top" "$head" "$ref" "$mb" "$counts"`,
		"git status --porcelain=v1 -b -z --untracked-files=all || exit",
		`printf '\\0'`,
		'if [ -n "$mb" ]; then git diff --name-status -z "$mb"; fi',
	]);
	const res = await execRemote(runner, host, cmd, opts);
	if (res.code !== 0) {
		const isNotRepo = /not a git repository/i.test(res.stderr);
		return {
			agent,
			mode,
			available: false,
			reason: isNotRepo ? "not_a_repo" : "git_failed",
			repo: null,
			root: null,
			branch: null,
			head: null,
			upstream: null,
			base: null,
			files: [],
			total: 0,
			truncated: false,
			added: 0,
			removed: 0,
			stamp: `ssh:${host.id}:err`,
		};
	}

	let branch: string | null = null;
	let ahead = 0;
	let behind = 0;
	let upstreamRef: string | null = null;
	const [root = "", head = "", baseRef = "", mergeBase = "", counts = ""] =
		res.stdout.split("\0", 5);
	const rest = res.stdout.split("\0").slice(5);
	const end = rest.indexOf("");
	const statusFields = rest.slice(0, end);
	const diffFields = rest.slice(end + 1).filter(Boolean);
	let files: ChangedFile[] = [];

	for (let i = 0; i < statusFields.length; i++) {
		const line = statusFields[i]!;
		if (line.startsWith("## ")) {
			const header = line
				.slice(3)
				.replace(/^(No commits yet|Initial commit) on /, "");
			if (header === "HEAD (no branch)") continue;
			const brPart = header.split(" ")[0] ?? "";
			const dots = brPart.indexOf("...");
			if (dots >= 0) {
				branch = brPart.slice(0, dots);
				upstreamRef = brPart.slice(dots + 3);
			} else {
				branch = brPart;
			}
			const aheadMatch = /ahead (\d+)/.exec(header);
			const behindMatch = /behind (\d+)/.exec(header);
			if (aheadMatch) ahead = Number.parseInt(aheadMatch[1]!, 10) || 0;
			if (behindMatch) behind = Number.parseInt(behindMatch[1]!, 10) || 0;
			continue;
		}
		if (line.length < 4) continue;
		const xy = line.slice(0, 2);
		const path = line.slice(3);
		const oldPath = /[RC]/.test(xy) ? statusFields[++i] : undefined;
		files.push({
			path,
			...(oldPath ? { oldPath } : {}),
			status: mapPorcelainStatus(xy),
			staged: xy[0] !== " " && xy[0] !== "?",
			unstaged: xy[1] !== " " || xy === "??",
			binary: false,
			added: null,
			removed: null,
			key: `${xy}:${path}`,
		});
	}

	if (mode === "base") {
		const local = new Map(files.map((f) => [f.path, f]));
		const changed: ChangedFile[] = [];
		for (let i = 0; i < diffFields.length; ) {
			const letter = diffFields[i++]![0]!;
			const oldPath = /[RC]/.test(letter) ? diffFields[i++] : undefined;
			const path = diffFields[i++];
			if (!path) break;
			changed.push({
				path,
				...(oldPath ? { oldPath } : {}),
				status: mapPorcelainStatus(letter),
				staged: local.get(path)?.staged ?? false,
				unstaged: local.get(path)?.unstaged ?? false,
				binary: false,
				added: null,
				removed: null,
				key: `${letter}:${path}`,
			});
		}
		files = mergeBase
			? [...changed, ...files.filter((f) => f.status === "untracked")]
			: [];
	}
	const [baseBehind = 0, baseAhead = 0] = counts.split(/\s+/).map(Number);

	const stamp = createHash("sha256")
		.update(res.stdout)
		.digest("hex")
		.slice(0, 12);

	return {
		agent,
		mode,
		...(mode === "base" && !mergeBase
			? { available: false, reason: "no_base" as const }
			: { available: true }),
		repo: posix.basename(root) || root,
		root,
		branch,
		head: head || null,
		upstream: upstreamRef ? { ref: upstreamRef, ahead, behind } : null,
		base: mergeBase
			? {
					ref: baseRef.replace(/^refs\/(remotes|heads)\//, ""),
					mergeBase,
					ahead: baseAhead,
					behind: baseBehind,
				}
			: null,
		files,
		total: files.length,
		truncated: false,
		added: 0,
		removed: 0,
		stamp,
	};
}

/** Run `git diff` over SSH for a single file and map to Pulsar `FileDiff`. */
export async function gitDiff(
	runner: SshRunner,
	host: SshHostConfig,
	cwd: string,
	mode: ChangesMode,
	filePath: string,
	opts: RemoteOpsOptions & { maxBytes?: number } = {},
): Promise<FileDiff> {
	const safeCwd = validateRemotePath(cwd);
	const safeFile = validateRemotePath(filePath);
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
	const cmd = inSh([
		enterRepo(safeCwd),
		`file=${shellQuotePosix(safeFile)}; ref=; mb=`,
		...(mode === "base"
			? [FIND_BASE, '[ -n "$mb" ] || exit']
			: [
					"mb=$(git rev-parse -q --verify HEAD || git hash-object -t tree /dev/null)",
				]),
		// Only a file that git lists as untracked is read without the index.
		'if [ -f "$file" ] && [ -n "$(git --literal-pathspecs ls-files -o --exclude-standard -- "$file" 2>/dev/null)" ]',
		'then git diff --no-index -- /dev/null "$file"; [ $? -le 1 ]',
		'else git --literal-pathspecs diff "$mb" -- "$file"; fi',
	]);
	const res = await execRemote(runner, host, cmd, {
		...opts,
		maxOutputBytes: maxBytes,
	});
	const binary = /^Binary files .* differ$/m.test(res.stdout);
	const tooLarge = Boolean(res.truncated);
	return {
		path: safeFile,
		status: "modified",
		binary,
		tooLarge,
		patch: res.code === 0 ? res.stdout : null,
		key: `${mode}:${safeFile}`,
	};
}

/** Open a remote interactive shell / PTY or pipe stream over SSH. */
export function openRemoteTerminal(
	runner: SshRunner,
	host: SshHostConfig,
	opts: {
		controlDir?: string;
		cwd?: string;
		command?: string;
		pty?: boolean;
		signal?: AbortSignal;
	} = {},
): SshStreamHandle {
	if (!runner.openStream) {
		throw new Error("SSH runner does not support interactive streams");
	}
	let remoteCommand: string | undefined;
	if (opts.cwd) {
		const qCwd = shellQuotePosix(validateRemotePath(opts.cwd));
		remoteCommand = opts.command
			? `cd ${qCwd} && ${opts.command}`
			: `cd ${qCwd} && exec "\${SHELL:-/bin/sh}" -l`;
	} else if (opts.command) {
		remoteCommand = opts.command;
	}
	if (remoteCommand?.includes("\0")) {
		throw new Error("remote terminal command must not contain null bytes");
	}
	const args = buildSshArgs(host, remoteCommand, {
		controlDir: opts.controlDir,
		pty: opts.pty !== false,
	});
	return runner.openStream({ bin: "ssh", args, signal: opts.signal });
}
