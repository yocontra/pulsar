import { closeSync, openSync, readSync, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import crossSpawn from "cross-spawn";
import {
	envValue,
	type PlatformCommand,
	parseShebang,
	pathext,
} from "./win-command.ts";

type Parse = (
	command: string,
	args: string[],
	options: { env?: NodeJS.ProcessEnv; cwd?: string },
) => {
	command: string;
	args: string[];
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

function extensionless(cmd: string, env: NodeJS.ProcessEnv): string | null {
	if (extname(cmd)) return null;
	const exts = pathext(env);
	if (/[\\/]/.test(cmd)) {
		if (exts.some((e) => isFile(cmd + e))) return null;
		return isFile(cmd) ? cmd : null;
	}
	for (const dir of envValue(env, "PATH").split(delimiter)) {
		if (!dir) continue;
		if (exts.some((e) => isFile(join(dir, cmd + e)))) return null;
		if (isFile(join(dir, cmd))) return join(dir, cmd);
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
	return parseShebang(buf.subarray(0, n).toString("utf8"));
}

/** Synchronous Windows command resolution for CLI-only callers (`spawnSync`). */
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
