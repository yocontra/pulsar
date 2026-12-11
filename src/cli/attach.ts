import { spawn } from "node:child_process";
import { agentAddr } from "../address.ts";
import type { TerminalAttachInfo } from "../http/wire.ts";
import { shQuote } from "../util.ts";
import { BOOL, cliParse, fail, withOperatorClient } from "./shared.ts";

function runInteractive(exe: string, args: string[], cwd?: string) {
	return new Promise<number>((resolve, reject) => {
		const c = spawn(exe, args, { ...(cwd ? { cwd } : {}), stdio: "inherit" });
		c.on("error", reject);
		c.on("close", (code) => resolve(code ?? 0));
	});
}

export async function runAttachCommand(rest: string[]) {
	const { values, positionals } = cliParse(rest, {
		shell: BOOL,
		ssh: BOOL,
		json: BOOL,
		help: { type: "boolean", short: "h" },
	});
	const usage = "usage: pulsar attach <agent:...> [--shell] [--ssh]";
	if (values.help) return console.log(usage);
	const [target] = positionals;
	if (!target) fail(usage);
	const info = await withOperatorClient((c) =>
		c.call<TerminalAttachInfo>("agent.attach_info", { agent: target }),
	);
	if (values.json) return console.log(JSON.stringify(info));
	if (!info.local) {
		if (info.machine.startsWith("-"))
			fail(`Invalid machine name "${info.machine}".`);
		const tmux = info.tmuxSession ?? info.tmuxPane;
		const cmd =
			!values.shell && tmux
				? info.tmuxSession && info.tmuxPane
					? `tmux attach-session -t ${shQuote(info.tmuxSession)} \\; select-pane -t ${shQuote(info.tmuxPane)}`
					: `tmux attach-session -t ${shQuote(tmux)}`
				: info.cwd
					? `cd ${shQuote(info.cwd)} && exec \${SHELL:-/bin/sh}`
					: `exec \${SHELL:-/bin/sh}`;
		if (values.ssh) {
			process.exitCode = await runInteractive("ssh", [
				"-t",
				"--",
				info.machine,
				cmd,
			]);
			return;
		}
		return console.log(
			`Agent ${agentAddr(info.agentName)} is on ${info.machine}.\nRun:\n  ssh -t -- ${shQuote(info.machine)} ${shQuote(cmd)}`,
		);
	}
	const sh =
		process.env.SHELL ||
		(process.platform === "win32" ? "powershell.exe" : "/bin/sh");
	const cmd: [string, string[]] | null =
		!values.shell && info.tmuxPane
			? ["tmux", ["attach-session", "-t", info.tmuxPane]]
			: info.cwd
				? [sh, []]
				: null;
	if (!cmd)
		fail(
			`Agent ${agentAddr(info.agentName)} has neither a tmux pane nor a working directory.`,
		);
	process.exitCode = await runInteractive(
		cmd[0],
		cmd[1],
		values.shell || !info.tmuxPane ? (info.cwd ?? undefined) : undefined,
	);
}
