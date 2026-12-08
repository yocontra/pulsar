import { closeSync, openSync, readSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import crossSpawn from "cross-spawn";

export interface PlatformCommand {
	cmd: string;
	args: string[];
	/** Set for cmd.exe, whose command line cross-spawn already quoted. */
	windowsVerbatimArguments?: boolean;
}

type Parse = (
	command: string,
	args: string[],
	options: { env?: NodeJS.ProcessEnv; cwd?: string },
) => {
	command: string;
	args: string[];
	/** The file it resolved to; unset when nothing on PATH matched. */
	file?: string;
	options: { windowsVerbatimArguments?: boolean };
};

const isFile = (p: string) => {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
};

/**
 * An extensionless script named `cmd` that comes first on PATH (or the path
 * itself), as Git Bash users keep them. Windows' PATHEXT lookup never sees
 * those, and would run a later `cmd.exe` instead. Null when a PATHEXT match
 * comes first or nothing matches.
 */
function extensionless(cmd: string, env: NodeJS.ProcessEnv): string | null {
	if (/[\\/]/.test(cmd)) return isFile(cmd) ? cmd : null;
	const get = (name: string) => {
		const key = Object.keys(env).find((k) => k.toUpperCase() === name);
		return key ? (env[key] ?? "") : "";
	};
	const exts = (get("PATHEXT") || ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.filter(Boolean);
	for (const dir of get("PATH").split(delimiter)) {
		if (!dir) continue;
		if (isFile(join(dir, cmd))) return join(dir, cmd);
		if (exts.some((e) => isFile(join(dir, cmd + e)))) return null;
	}
	return null;
}

/** The interpreter a script's `#!` line names: `sh` for `/bin/sh`, X for `env X`. */
export function shebangInterpreter(file: string): string | null {
	const buf = Buffer.alloc(200);
	let n = 0;
	try {
		const fd = openSync(file, "r");
		try {
			n = readSync(fd, buf, 0, buf.length, 0);
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
	const m = /^#!\s*(\S+)(?:[ \t]+(\S+))?/.exec(
		buf.subarray(0, n).toString("utf8"),
	);
	if (!m) return null;
	const [, program, arg] = m as unknown as [string, string, string?];
	// A Windows path (`#!C:\...\node.exe`) runs as written.
	if (isAbsolute(program) && /^[A-Za-z]:/.test(program)) return program;
	const name = program.split("/").pop() ?? program;
	return name === "env" && arg ? arg : name;
}

/**
 * What actually starts `cmd` on this platform. Unchanged on macOS and Linux.
 * On Windows, Node starts only `.exe` files by name: npm installs CLIs
 * (`codex`, `claude`, `opencode`, …) as `.cmd` shims, which must go through
 * cmd.exe with careful quoting, and a script with a shebang through its
 * interpreter. cross-spawn resolves PATH with PATHEXT and does both.
 */
export function platformCommand(
	cmd: string,
	args: string[],
	opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): PlatformCommand {
	if (process.platform !== "win32") return { cmd, args };
	const parse = (crossSpawn as unknown as { _parse: Parse })._parse;
	const script = extensionless(cmd, opts.env ?? process.env);
	const interpreter = script && shebangInterpreter(script);
	const p =
		script && interpreter
			? parse(interpreter, [script, ...args], opts)
			: parse(cmd, args, opts);
	return {
		cmd: p.command,
		args: p.args,
		...(p.options.windowsVerbatimArguments
			? { windowsVerbatimArguments: true }
			: {}),
	};
}

/**
 * Ends a process and everything it started. Windows has no process groups
 * to signal: taskkill walks the tree instead.
 */
export function killTree(pid: number, signal: NodeJS.Signals): void {
	if (process.platform === "win32") {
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
