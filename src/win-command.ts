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
	options: { windowsVerbatimArguments?: boolean };
};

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
	const p = parse(cmd, args, opts);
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
