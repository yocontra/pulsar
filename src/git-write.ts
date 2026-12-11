import { realpath } from "node:fs/promises";
import { isAbsolute, win32 } from "node:path";
import { type ExecResult, exec, type Lane } from "./exec.ts";

export type GitErrorCode =
	| "not_a_worktree"
	| "timeout"
	| "overflow"
	| "spawn"
	| "failed";

export type GitResult =
	| { ok: true; stdout: string; stderr: string; root: string }
	| {
			ok: false;
			code: GitErrorCode;
			message: string;
			exitCode: number | null;
			stdout: string;
			stderr: string;
	  };

export interface GitRunOptions {
	mode?: "write" | "read";
	timeoutMs?: number;
	lane?: Lane;
	maxBuffer?: number;
	env?: Record<string, string>;
	root?: string;
}

export const GIT_SAFE_CONFIG = [
	"--no-pager",
	"-c",
	"core.quotepath=off",
	"-c",
	"color.ui=false",
	"-c",
	"core.fsmonitor=false",
];

const REPO_VARS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
];

const NO_ASKPASS =
	process.platform === "darwin"
		? "/usr/bin/false"
		: process.platform === "win32"
			? win32.join(
					process.env.ProgramFiles || "C:\\Program Files",
					"Git",
					"usr",
					"bin",
					"false.exe",
				)
			: "/bin/false";

export function safeGitEnv(
	mode: "write" | "read" = "write",
	sshCommand = process.env.GIT_SSH_COMMAND || "ssh",
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	for (const k of REPO_VARS) delete env[k];
	Object.assign(env, {
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: NO_ASKPASS,
		SSH_ASKPASS: NO_ASKPASS,
		SSH_ASKPASS_REQUIRE: "never",
		GCM_INTERACTIVE: "never",
		GIT_SSH_COMMAND: `${sshCommand} -o BatchMode=yes`,
		GIT_EDITOR: "true",
		GIT_SEQUENCE_EDITOR: "true",
		GIT_MERGE_AUTOEDIT: "no",
		GIT_PAGER: "cat",
		PAGER: "cat",
		GIT_LITERAL_PATHSPECS: "1",
		GH_PROMPT_DISABLED: "1",
		GH_NO_UPDATE_NOTIFIER: "1",
		GH_SPINNER_DISABLED: "1",
		GH_PAGER: "cat",
		NO_COLOR: "1",
	});
	if (mode === "read") env.GIT_OPTIONAL_LOCKS = "0";
	else delete env.GIT_OPTIONAL_LOCKS;
	return env;
}

export async function worktreeRoot(cwd: string): Promise<string | null> {
	if (!isAbsolute(cwd)) return null;
	let dir: string;
	try {
		dir = await realpath(cwd);
	} catch {
		return null;
	}
	const r = await exec(
		"git",
		[
			...GIT_SAFE_CONFIG,
			"-C",
			dir,
			"rev-parse",
			"--is-inside-work-tree",
			"--show-toplevel",
		],
		{ env: safeGitEnv("read"), timeoutMs: 10_000, lane: "user" },
	);
	const [inside, top] = r.stdout.trim().split("\n");
	if (!r.ok || inside !== "true" || !top) return null;
	try {
		return await realpath(top);
	} catch {
		return null;
	}
}

export function runGit(
	cwd: string,
	args: string[],
	opts: GitRunOptions = {},
): Promise<GitResult> {
	return run("git", cwd, args, opts);
}

export function runGh(
	cwd: string,
	args: string[],
	opts: GitRunOptions = {},
): Promise<GitResult> {
	return run("gh", cwd, args, opts);
}

export function runGlab(
	cwd: string,
	args: string[],
	opts: GitRunOptions = {},
): Promise<GitResult> {
	return run("glab", cwd, args, opts);
}

const queues = new Map<string, Promise<unknown>>();

async function run(
	cmd: "git" | "gh" | "glab",
	cwd: string,
	args: string[],
	opts: GitRunOptions,
): Promise<GitResult> {
	const mode = opts.mode ?? "write";
	const root = opts.root ?? (await worktreeRoot(cwd));
	if (!root)
		return {
			ok: false,
			code: "not_a_worktree",
			message: `${cwd} is not inside a git worktree`,
			exitCode: null,
			stdout: "",
			stderr: "",
		};
	const timeoutMs = opts.timeoutMs ?? (mode === "write" ? 60_000 : 10_000);
	const go = async (): Promise<GitResult> => {
		const ssh =
			process.env.GIT_SSH_COMMAND ||
			(mode === "write" ? await configured(root, "core.sshCommand") : null) ||
			"ssh";
		const env = { ...safeGitEnv(mode, ssh), ...opts.env };
		const r = await exec(
			cmd,
			cmd === "git" ? [...GIT_SAFE_CONFIG, "-C", root, ...args] : args,
			{
				cwd: root,
				env,
				lane: opts.lane ?? "user",
				timeoutMs,
				maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
				killSignal: "SIGTERM",
				group: true,
			},
		);
		return result(cmd, root, r, timeoutMs);
	};
	if (mode === "read") return go();
	const prev = queues.get(root) ?? Promise.resolve();
	const next = prev.then(go, go);
	queues.set(root, next);
	try {
		return await next;
	} finally {
		if (queues.get(root) === next) queues.delete(root);
	}
}

async function configured(root: string, key: string): Promise<string | null> {
	const r = await exec(
		"git",
		[...GIT_SAFE_CONFIG, "-C", root, "config", "--get", key],
		{ env: safeGitEnv("read"), timeoutMs: 5000, lane: "user" },
	);
	return r.ok ? r.stdout.trim() || null : null;
}

function result(
	cmd: string,
	root: string,
	r: ExecResult,
	timeoutMs: number,
): GitResult {
	const stderr = r.stderr ?? "";
	if (r.ok) return { ok: true, stdout: r.stdout, stderr, root };
	const fail = (code: GitErrorCode, message: string): GitResult => ({
		ok: false,
		code,
		message,
		exitCode: r.code,
		stdout: r.stdout,
		stderr,
	});
	if (r.timedOut)
		return fail(
			"timeout",
			`${cmd} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`,
		);
	if (r.overflow) return fail("overflow", `${cmd} wrote too much output`);
	if (r.code === null && /ENOENT|not found/i.test(r.error ?? ""))
		return fail("spawn", `${cmd} is not installed on this machine`);
	const lines = stderr
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const msg =
		[...lines].reverse().find((l) => /^(fatal|error|remote):/i.test(l)) ??
		lines.at(-1) ??
		r.error ??
		`${cmd} failed`;
	return fail("failed", msg.slice(0, 500));
}
