import type { PluginCliContext, PluginCommand } from "../../../plugin-sdk.ts";
import {
	formatSshTarget,
	type SshHostConfig,
	type SshHostProbeResult,
	validateHostId,
	validateSshHostInput,
} from "./control-master.ts";

export const SSH_HELP = `usage: pulsar ssh <command>

commands:
  add <name> <target> [-i <keyfile>] [-p <port>] [--cwd <path>] [--label <label>]
                        Add an SSH host (uses ~/.ssh/config, ssh-agent, or -i path only)
  ls                    List configured SSH hosts
  test <name>           Test SSH connectivity and host-key fingerprint
  rm <name>             Remove a configured SSH host
  help                  Show this help text`;

interface ListedHost extends SshHostConfig {
	status?: string;
	latencyMs?: number;
	hostKeyFingerprint?: string;
}

export function parseSshAddArgs(args: readonly string[]): SshHostConfig {
	const positionals: string[] = [];
	let identityFile: string | undefined;
	let port: string | undefined;
	let defaultCwd: string | undefined;
	let label: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "-i" || arg === "--identity") {
			const val = args[++i];
			if (!val) throw new Error(`${arg} requires a key file path`);
			identityFile = val;
		} else if (arg === "-p" || arg === "--port") {
			const val = args[++i];
			if (!val) throw new Error(`${arg} requires a port number`);
			port = val;
		} else if (arg === "--cwd") {
			const val = args[++i];
			if (!val) throw new Error("--cwd requires a remote directory path");
			defaultCwd = val;
		} else if (arg === "--label") {
			const val = args[++i];
			if (!val) throw new Error("--label requires a label string");
			label = val;
		} else if (arg.startsWith("-")) {
			throw new Error(`unknown flag "${arg}"`);
		} else {
			positionals.push(arg);
		}
	}

	if (positionals.length < 2) {
		throw new Error(
			"usage: pulsar ssh add <name> <target> [-i <keyfile>] [-p <port>]",
		);
	}
	if (positionals.length > 2) {
		throw new Error(`unexpected argument "${positionals[2]}"`);
	}
	const [name, target] = positionals;
	return validateSshHostInput({
		id: name,
		target,
		...(identityFile !== undefined ? { identityFile } : {}),
		...(port !== undefined ? { port } : {}),
		...(defaultCwd !== undefined ? { defaultCwd } : {}),
		...(label !== undefined ? { label } : {}),
	});
}

export async function runSshCli(
	rest: readonly string[],
	ctx: Pick<PluginCliContext, "call">,
	io: {
		out?: (line: string) => void;
		err?: (line: string) => void;
	} = {},
): Promise<number> {
	const out = io.out ?? ((line) => console.log(line));
	const err = io.err ?? ((line) => console.error(line));
	const [verb, ...args] = rest;

	try {
		switch (verb) {
			case undefined:
			case "help":
			case "--help":
			case "-h":
				out(SSH_HELP);
				return 0;

			case "add": {
				const host = parseSshAddArgs(args);
				const res = await ctx.call<{ host: SshHostConfig }>(
					"plugin.ssh.hosts.add",
					host as unknown as Record<string, unknown>,
				);
				const saved = res?.host ?? host;
				out(
					`Added SSH host "${saved.id}" (${formatSshTarget(saved)}${saved.port ? `:${saved.port}` : ""})`,
				);
				return 0;
			}

			case "ls":
			case "list": {
				const res = await ctx.call<{ hosts: ListedHost[] }>(
					"plugin.ssh.hosts.list",
					{},
				);
				const hosts = res?.hosts ?? [];
				if (hosts.length === 0) {
					out("No SSH hosts configured.");
					return 0;
				}
				for (const h of hosts) {
					const portPart = h.port ? `:${h.port}` : "";
					const keyPart = h.identityFile ? ` -i ${h.identityFile}` : "";
					const statusPart = h.status ? ` [${h.status}]` : "";
					out(
						`${h.id}\t${formatSshTarget(h)}${portPart}${keyPart}${statusPart}`,
					);
				}
				return 0;
			}

			case "test": {
				if (!args[0]) {
					err("usage: pulsar ssh test <name>");
					return 1;
				}
				const id = validateHostId(args[0]);
				const res = await ctx.call<SshHostProbeResult>(
					"plugin.ssh.hosts.test",
					{ id },
				);
				if (res.ok) {
					const fp = res.hostKeyFingerprint
						? ` fingerprint=${res.hostKeyFingerprint}`
						: "";
					const uname = res.remoteUname ? ` uname="${res.remoteUname}"` : "";
					out(`OK ${id} (${res.target}) ${res.latencyMs}ms${fp}${uname}`);
					return 0;
				}
				err(`FAIL ${id} (${res.target}): ${res.error ?? "unreachable"}`);
				return 1;
			}

			case "rm":
			case "remove":
			case "delete": {
				if (!args[0]) {
					err("usage: pulsar ssh rm <name>");
					return 1;
				}
				const id = validateHostId(args[0]);
				const res = await ctx.call<{ removed: boolean }>(
					"plugin.ssh.hosts.remove",
					{ id },
				);
				if (!res?.removed) {
					err(`SSH host "${id}" not found.`);
					return 1;
				}
				out(`Removed SSH host "${id}".`);
				return 0;
			}

			default:
				err(`unknown ssh command "${verb}". Run pulsar ssh help.`);
				return 1;
		}
	} catch (e) {
		err(e instanceof Error ? e.message : String(e));
		return 1;
	}
}

export const sshCommands: readonly PluginCommand[] = [
	{
		name: "ssh",
		synopsis: "ssh [add|ls|test|rm]",
		summary: "manage remote SSH hosts using ~/.ssh/config and ssh-agent",
		usage: SSH_HELP,
		run: (args, ctx) => runSshCli(args, ctx),
	},
];
