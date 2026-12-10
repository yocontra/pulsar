import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { agentAddr } from "../address.ts";
import { shQuote } from "../util.ts";
import { fail, operatorClient } from "./shared.ts";

export async function runAttachCommand(rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		options: {
			shell: { type: "boolean" },
			ssh: { type: "boolean" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
		allowPositionals: true,
	});
	const usage = "usage: pulsar attach <agent:...> [--shell] [--ssh]";
	if (values.help) {
		console.log(usage);
		return;
	}
	const [target] = positionals;
	if (!target) fail(usage);
	const client = await operatorClient();
	let info: import("../http/wire.ts").TerminalAttachInfo;
	try {
		info = await client.call<import("../http/wire.ts").TerminalAttachInfo>(
			"agent.attach_info",
			{ agent: target },
		);
	} finally {
		client.close();
	}
	if (values.json) {
		console.log(JSON.stringify(info));
		return;
	}
	if (!info.local) {
		if (info.machine.startsWith("-"))
			fail(`Invalid machine name "${info.machine}".`);
		const tmuxTarget = info.tmuxSession ?? info.tmuxPane;
		const remoteCmd =
			!values.shell && tmuxTarget
				? info.tmuxSession && info.tmuxPane
					? `tmux attach-session -t ${shQuote(info.tmuxSession)} \\; select-pane -t ${shQuote(info.tmuxPane)}`
					: `tmux attach-session -t ${shQuote(tmuxTarget)}`
				: info.cwd
					? `cd ${shQuote(info.cwd)} && exec \${SHELL:-/bin/sh}`
					: `exec \${SHELL:-/bin/sh}`;
		if (values.ssh) {
			const code = await new Promise<number>((resolve, reject) => {
				const child = spawn("ssh", ["-t", "--", info.machine, remoteCmd], {
					stdio: "inherit",
				});
				child.on("error", reject);
				child.on("close", (c) => resolve(c ?? 0));
			});
			process.exitCode = code;
			return;
		}
		console.log(
			`Agent ${agentAddr(info.agentName)} is on ${info.machine}.\nRun:\n  ssh -t -- ${shQuote(info.machine)} ${shQuote(remoteCmd)}`,
		);
		return;
	}
	const cmd: [string, string[]] | null =
		!values.shell && info.tmuxPane
			? ["tmux", ["attach-session", "-t", info.tmuxPane]]
			: info.cwd
				? [
						process.env.SHELL ||
							(process.platform === "win32" ? "powershell.exe" : "/bin/sh"),
						[],
					]
				: null;
	if (!cmd) {
		fail(
			`Agent ${agentAddr(info.agentName)} has neither a tmux pane nor a working directory.`,
		);
	}
	const [exe, args] = cmd;
	const code = await new Promise<number>((resolve, reject) => {
		const child = spawn(exe, args, {
			...(values.shell || !info.tmuxPane ? { cwd: info.cwd ?? undefined } : {}),
			stdio: "inherit",
		});
		child.on("error", reject);
		child.on("close", (c) => resolve(c ?? 0));
	});
	process.exitCode = code;
}
