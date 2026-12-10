/** Zero-config workspace detection: `.env*`, package manager, scripts, and safe script execution. */

import { spawn } from "node:child_process";
import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RepoScript, ScriptRunResult } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";

export type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

/** Allowed `.env*` candidates copied into fresh worktrees (excludes `.env.production*` / `.env.prod*`). */
const ENV_CANDIDATES = [
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.test",
	".env.test.local",
] as const;

const MAX_ENV_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const DEFAULT_SCRIPT_TIMEOUT_MS = 120_000;
const MAX_SCRIPT_OUTPUT_BYTES = 64 * 1024;

const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const MAKE_TARGET_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\s*:([^=]|$)/;
const JUST_RECIPE_RE =
	/^([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\s+[^:]+)?:\s*(?:#.*)?$/;

async function isSafeRegularFile(
	path: string,
	maxBytes: number,
): Promise<boolean> {
	const st = await lstat(path).catch(() => null);
	if (!st || st.isSymbolicLink() || !st.isFile()) return false;
	return st.size <= maxBytes;
}

/**
 * Detects top-level local `.env*` files safe to copy into new worktrees.
 * Rejects symlinks, files larger than 256 KB, and production env files.
 */
export async function detectEnvFiles(root: string): Promise<string[]> {
	const found: string[] = [];
	for (const name of ENV_CANDIDATES) {
		const full = join(root, name);
		if (await isSafeRegularFile(full, MAX_ENV_BYTES)) found.push(name);
	}
	return found;
}

/**
 * Copies detected top-level `.env*` files from `srcRoot` to `dstRoot`.
 * Skips existing destination files, rejects symlinks and files > 256 KB, and sets mode 0600.
 */
export async function copyDetectedEnvFiles(
	srcRoot: string,
	dstRoot: string,
): Promise<string[]> {
	if (resolve(srcRoot) === resolve(dstRoot)) return [];
	const candidates = await detectEnvFiles(srcRoot);
	const copied: string[] = [];
	for (const name of candidates) {
		const src = join(srcRoot, name);
		const dst = join(dstRoot, name);
		const existing = await lstat(dst).catch(() => null);
		if (existing) continue;
		if (!(await isSafeRegularFile(src, MAX_ENV_BYTES))) continue;
		const data = await readFile(src);
		if (data.byteLength > MAX_ENV_BYTES) continue;
		await writeFile(dst, data, { mode: 0o600 });
		if (process.platform !== "win32") await chmod(dst, 0o600).catch(() => {});
		copied.push(basename(dst));
	}
	return copied;
}

/** Detects the project's package manager from lockfiles (falling back to `packageManager` or `npm`). */
export async function detectPackageManager(
	root: string,
): Promise<PackageManager> {
	const checks: Array<[string, PackageManager]> = [
		["bun.lock", "bun"],
		["bun.lockb", "bun"],
		["pnpm-lock.yaml", "pnpm"],
		["yarn.lock", "yarn"],
		["package-lock.json", "npm"],
	];
	for (const [file, pm] of checks) {
		if (await isSafeRegularFile(join(root, file), MAX_MANIFEST_BYTES * 64))
			return pm;
	}
	const pkgPath = join(root, "package.json");
	if (await isSafeRegularFile(pkgPath, MAX_MANIFEST_BYTES)) {
		try {
			const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as {
				packageManager?: unknown;
			};
			if (typeof parsed.packageManager === "string") {
				const prefix = parsed.packageManager.split("@")[0]?.trim();
				if (
					prefix === "bun" ||
					prefix === "pnpm" ||
					prefix === "yarn" ||
					prefix === "npm"
				)
					return prefix;
			}
		} catch {
			// Ignore malformed package.json here; handled cleanly by callers.
		}
	}
	return "npm";
}

/** Auto-detects runnable scripts from `package.json`, `Makefile`, and `justfile` with zero repo config files. */
export async function detectRepoScripts(root: string): Promise<RepoScript[]> {
	const out: RepoScript[] = [];
	const seenIds = new Set<string>();
	const add = (script: RepoScript) => {
		if (seenIds.has(script.id)) return;
		seenIds.add(script.id);
		out.push(script);
	};

	const pkgPath = join(root, "package.json");
	if (await isSafeRegularFile(pkgPath, MAX_MANIFEST_BYTES)) {
		try {
			const pm = await detectPackageManager(root);
			const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
				scripts?: Record<string, unknown>;
			};
			if (pkg.scripts && typeof pkg.scripts === "object") {
				for (const [name, cmd] of Object.entries(pkg.scripts)) {
					if (
						typeof cmd !== "string" ||
						!SAFE_SCRIPT_NAME_RE.test(name) ||
						name.startsWith("-")
					)
						continue;
					add({
						id: `pkg:${name}`,
						source: "package.json",
						name,
						command: cmd,
						runner: pm,
					});
				}
			}
		} catch {
			// Ignore malformed package.json
		}
	}

	for (const makeName of ["Makefile", "makefile"]) {
		const makePath = join(root, makeName);
		if (!(await isSafeRegularFile(makePath, MAX_MANIFEST_BYTES))) continue;
		const text = await readFile(makePath, "utf8");
		for (const rawLine of text.split(/\r?\n/)) {
			const match = MAKE_TARGET_RE.exec(rawLine);
			if (!match) continue;
			const target = match[1]!;
			if (target.startsWith(".") || target.includes("%")) continue;
			add({
				id: `make:${target}`,
				source: "Makefile",
				name: target,
				command: `make ${target}`,
				runner: "make",
			});
		}
		break;
	}

	for (const justName of ["justfile", "Justfile"]) {
		const justPath = join(root, justName);
		if (!(await isSafeRegularFile(justPath, MAX_MANIFEST_BYTES))) continue;
		const text = await readFile(justPath, "utf8");
		for (const rawLine of text.split(/\r?\n/)) {
			const trimmed = rawLine.trim();
			if (
				!trimmed ||
				trimmed.startsWith("#") ||
				trimmed.includes(":=") ||
				/^(alias|set|export|mod|import)\b/.test(trimmed)
			)
				continue;
			// Only unindented recipe headers are runnable recipes.
			if (/^\s/.test(rawLine)) continue;
			const match = JUST_RECIPE_RE.exec(trimmed);
			if (!match) continue;
			const recipe = match[1]!;
			add({
				id: `just:${recipe}`,
				source: "justfile",
				name: recipe,
				command: `just ${recipe}`,
				runner: "just",
			});
		}
		break;
	}

	return out;
}

/**
 * Executes an auto-detected script by `scriptId` directly (`shell: false`),
 * enforcing a timeout and 64 KB cap per output stream.
 */
export async function runRepoScript(
	root: string,
	scriptId: string,
	opts: { timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<ScriptRunResult> {
	const scripts = await detectRepoScripts(root);
	const script = scripts.find((s) => s.id === scriptId);
	if (!script) {
		throw new RpcError(
			"not_found",
			`Script "${scriptId}" was not found in package.json, Makefile, or justfile.`,
		);
	}
	let cmd: string;
	let args: string[];
	if (script.source === "package.json") {
		cmd = script.runner;
		args = ["run", script.name];
	} else if (script.source === "Makefile") {
		cmd = "make";
		args = [script.name];
	} else {
		cmd = "just";
		args = [script.name];
	}
	const timeoutMs = opts.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
	const maxBytes = opts.maxOutputBytes ?? MAX_SCRIPT_OUTPUT_BYTES;
	return await runBoundedCommand(root, cmd, args, timeoutMs, maxBytes);
}

/** Runs an optional setup command configured in Pulsar's SQLite store inside a fresh worktree. */
export async function runConfiguredSetupCommand(
	cwd: string,
	command: string,
	timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS,
): Promise<ScriptRunResult> {
	const shell = process.platform === "win32" ? "cmd" : "/bin/sh";
	const args = process.platform === "win32" ? ["/c", command] : ["-c", command];
	return await runBoundedCommand(
		cwd,
		shell,
		args,
		timeoutMs,
		MAX_SCRIPT_OUTPUT_BYTES,
	);
}

function appendCapped(
	buf: {
		text: string;
		bytes: number;
		truncated: boolean;
		decoder: StringDecoder;
	},
	chunk: Buffer,
	maxBytes: number,
) {
	if (buf.truncated) return;
	const remaining = maxBytes - buf.bytes;
	if (chunk.byteLength <= remaining) {
		buf.text += buf.decoder.write(chunk);
		buf.bytes += chunk.byteLength;
	} else {
		buf.text +=
			buf.decoder.write(chunk.subarray(0, remaining)) + buf.decoder.end();
		buf.text += "\n...[truncated]";
		buf.bytes = maxBytes;
		buf.truncated = true;
	}
}

function runBoundedCommand(
	cwd: string,
	cmd: string,
	args: string[],
	timeoutMs: number,
	maxBytes: number,
): Promise<ScriptRunResult> {
	const start = Date.now();
	return new Promise((resolveRun) => {
		const child = spawn(cmd, args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		const out = {
			text: "",
			bytes: 0,
			truncated: false,
			decoder: new StringDecoder("utf8"),
		};
		const err = {
			text: "",
			bytes: 0,
			truncated: false,
			decoder: new StringDecoder("utf8"),
		};
		let timedOut = false;
		let settled = false;

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 2000).unref();
		}, timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) =>
			appendCapped(out, chunk, maxBytes),
		);
		child.stderr?.on("data", (chunk: Buffer) =>
			appendCapped(err, chunk, maxBytes),
		);

		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const stderrText = timedOut
				? `${err.text}${err.text ? "\n" : ""}Command timed out after ${timeoutMs}ms.`
				: err.text;
			resolveRun({
				ok: !timedOut && exitCode === 0,
				exitCode,
				stdout: out.text,
				stderr: stderrText,
				durationMs: Date.now() - start,
			});
		};

		child.on("error", (error) => {
			appendCapped(err, Buffer.from(error.message), maxBytes);
			finish(null);
		});
		child.on("close", (code) => finish(code));
	});
}
