import { definePlugin, type PluginCommand } from "../../../plugin-sdk.ts";
import type { PortForward } from "./proxy.ts";

function parseOpenArgs(args: string[]): {
	port: number;
	label?: string;
	host?: string;
	visibility?: "owner" | "team";
} | null {
	let portRaw: string | undefined;
	let label: string | undefined;
	let host: string | undefined;
	let team = false;

	for (let i = 0; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--team") {
			team = true;
		} else if (tok === "--label" && args[i + 1]) {
			label = args[++i];
		} else if (tok.startsWith("--label=")) {
			label = tok.slice("--label=".length);
		} else if (tok === "--host" && args[i + 1]) {
			host = args[++i];
		} else if (tok.startsWith("--host=")) {
			host = tok.slice("--host=".length);
		} else if (!tok.startsWith("-") && portRaw === undefined) {
			portRaw = tok;
		}
	}

	if (!portRaw || !/^\d+$/.test(portRaw)) return null;
	return {
		port: Number(portRaw),
		...(label ? { label } : {}),
		...(host ? { host } : {}),
		...(team ? { visibility: "team" as const } : {}),
	};
}

export const portsCommands: readonly PluginCommand[] = [
	{
		name: "port",
		synopsis: "port <open <port> [--label name] [--team] | ls | close <id>>",
		summary: "manage loopback port forwards over Pulsar HTTP",
		usage: `usage:
  pulsar port open <port> [--label name] [--host 127.0.0.1|::1] [--team]
  pulsar port ls
  pulsar port close <id>`,
		async run(args, ctx) {
			const [verb, ...rest] = args;
			if (!verb || verb === "help" || verb === "--help" || verb === "-h") {
				console.log(this.usage);
				return 0;
			}
			if (verb === "open") {
				const parsed = parseOpenArgs(rest);
				if (!parsed) {
					console.error(this.usage);
					return 1;
				}
				const res = await ctx.call<{ forward: PortForward }>(
					"ports.open",
					parsed,
				);
				const fwd = res.forward;
				console.log(
					`${fwd.id}  ${fwd.host}:${fwd.port}  ${fwd.visibility}  ${fwd.label}  ${fwd.proxyPath}`,
				);
				return 0;
			}
			if (verb === "ls" || verb === "list") {
				const res = await ctx.call<{ forwards: PortForward[] }>("ports.list");
				if (res.forwards.length === 0) {
					console.log("no active port forwards");
					return 0;
				}
				for (const fwd of res.forwards) {
					console.log(
						`${fwd.id}  ${fwd.host}:${fwd.port}  ${fwd.visibility}  ${fwd.label}  ${fwd.proxyPath}`,
					);
				}
				return 0;
			}
			if (verb === "close") {
				const id = rest[0];
				if (!id) {
					console.error("usage: pulsar port close <id>");
					return 1;
				}
				const res = await ctx.call<{ closed: PortForward }>("ports.close", {
					id,
				});
				console.log(
					`closed ${res.closed.id} (${res.closed.host}:${res.closed.port})`,
				);
				return 0;
			}
			console.error(`unknown port subcommand "${verb}"\n${this.usage}`);
			return 1;
		},
	},
];

export const portsCliPlugin = definePlugin({
	id: "ports",
	name: "Port Forwards",
	commands: portsCommands,
});
