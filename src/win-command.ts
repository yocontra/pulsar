import { open, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, normalize, resolve } from "node:path";

export interface PlatformCommand {
	cmd: string;
	args: string[];
	/** Set for cmd.exe, whose command line is already quoted. */
	windowsVerbatimArguments?: boolean;
}

const WINDOWS = process.platform === "win32";
const IS_EXECUTABLE = /\.(?:com|exe)$/i;
const IS_CMD_SHIM = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/i;
const META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

export function envValue(env: NodeJS.ProcessEnv, name: string): string {
	const key = Object.keys(env).find((k) => k.toUpperCase() === name);
	return key ? (env[key] ?? "") : "";
}

export function pathext(env: NodeJS.ProcessEnv): string[] {
	return (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.filter(Boolean);
}

/** Parses a `#!` line from a script header: `sh` for `/bin/sh`, X for `env X`. */
export function parseShebang(header: string): string | null {
	const m = /^#!\s*(\S+)(?:[ \t]+(\S+))?/.exec(header);
	if (!m) return null;
	const [, program, arg] = m as unknown as [string, string, string?];
	// A Windows path (`#!C:\...\node.exe`) runs as written.
	if (isAbsolute(program) && /^[A-Za-z]:/.test(program)) return program;
	const name = program.split("/").pop() ?? program;
	return name === "env" && arg ? arg : name;
}

function escapeCommand(arg: string): string {
	return arg.replace(META_CHARS, "^$1");
}

function escapeArgument(arg: string, doubleEscapeMetaChars: boolean): string {
	let quoted = `${arg}`
		.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"')
		.replace(/(?=(\\+?)?)\1$/, "$1$1");
	quoted = `"${quoted}"`.replace(META_CHARS, "^$1");
	return doubleEscapeMetaChars ? quoted.replace(META_CHARS, "^$1") : quoted;
}

/** Wraps a non-executable Windows target (`.cmd`, `.bat`, script) in `cmd.exe`. */
export function cmdShellCommand(
	cmd: string,
	args: string[],
	resolvedFile: string | undefined,
	env: NodeJS.ProcessEnv,
): PlatformCommand {
	const doubleEscape = !!resolvedFile && IS_CMD_SHIM.test(resolvedFile);
	const escapedCmd = escapeCommand(normalize(cmd));
	const escapedArgs = args.map((a) => escapeArgument(a, doubleEscape));
	const shellCommand = [escapedCmd, ...escapedArgs].join(" ");
	return {
		cmd: envValue(env, "ComSpec") || "cmd.exe",
		args: ["/d", "/s", "/c", `"${shellCommand}"`],
		windowsVerbatimArguments: true,
	};
}

async function isFileAsync(p: string): Promise<boolean> {
	try {
		return (await stat(p)).isFile();
	} catch {
		return false;
	}
}

async function resolveWithExts(
	base: string,
	exts: string[],
): Promise<string | undefined> {
	if (await isFileAsync(base)) return base;
	for (const ext of exts) {
		if (await isFileAsync(base + ext)) return base + ext;
	}
	return undefined;
}

export async function resolveCommandAsync(
	cmd: string,
	env: NodeJS.ProcessEnv,
	cwd?: string,
): Promise<string | undefined> {
	const exts = pathext(env);
	if (/[\\/]/.test(cmd))
		return resolveWithExts(cwd ? resolve(cwd, cmd) : cmd, exts);
	for (const dir of envValue(env, "PATH").split(delimiter)) {
		if (!dir) continue;
		// An extensionless script earlier on PATH wins over a later .exe.
		const hit = await resolveWithExts(join(dir, cmd), exts);
		if (hit) return hit;
	}
	return undefined;
}

/** Async version of `shebangInterpreter` for runtime daemon/exec paths. */
export async function shebangInterpreterAsync(
	file: string,
): Promise<string | null> {
	const buf = Buffer.alloc(200);
	let n = 0;
	try {
		const fh = await open(file, "r");
		try {
			({ bytesRead: n } = await fh.read(buf, 0, buf.length, 0));
		} finally {
			await fh.close();
		}
	} catch {
		return null;
	}
	return parseShebang(buf.subarray(0, n).toString("utf8"));
}

/**
 * Async version of `platformCommand` with zero synchronous filesystem calls,
 * safe for the daemon and MCP server event loops.
 */
export async function platformCommandAsync(
	cmd: string,
	args: string[],
	opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<PlatformCommand> {
	if (!WINDOWS) return { cmd, args };
	const env = opts.env ?? process.env;
	let command = cmd;
	let launchArgs = args;
	let resolved = await resolveCommandAsync(cmd, env, opts.cwd);
	if (resolved && !IS_EXECUTABLE.test(resolved)) {
		const interpreter = await shebangInterpreterAsync(resolved);
		if (interpreter) {
			launchArgs = [resolved, ...args];
			command = interpreter;
			resolved = await resolveCommandAsync(interpreter, env, opts.cwd);
		}
	}
	if (resolved && IS_EXECUTABLE.test(resolved))
		return { cmd: resolved, args: launchArgs };
	return cmdShellCommand(resolved ?? command, launchArgs, resolved, env);
}

/**
 * Ends a process and everything it started. Windows has no process groups
 * to signal: taskkill walks the tree instead.
 */
export function killTree(pid: number, signal: NodeJS.Signals): void {
	if (WINDOWS) {
		void import("node:child_process").then(({ execFile }) =>
			execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {}).on(
				"error",
				() => {},
			),
		);
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		// Already gone.
	}
}
