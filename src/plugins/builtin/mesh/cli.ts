import {
	fail,
	runningClient,
	sayHello,
	withOperatorClient,
} from "../../../cli/shared.ts";
import { definePlugin, type PluginCommand } from "../../../plugin-sdk.ts";

export const meshCommands: readonly PluginCommand[] = [
	{
		name: "mesh",
		synopsis: "mesh [status|on|off|...]",
		summary: "link your other machines and phone (off until turned on)",
		usage: `usage: pulsar mesh [status|on|off|list|allow|deny|forget|owner]

Run pulsar mesh --help for the options.`,
		async run(rest) {
			const [verb, ...args] = rest;
			const mesh = await import("../../../setup/mesh-cli.ts");
			if (
				(verb === "on" || verb === "off") &&
				args.some((a) => a === "--help" || a === "-h")
			) {
				console.log(mesh.MESH_HELP);
				return 0;
			}
			switch (verb) {
				case undefined:
				case "status": {
					const client = await runningClient();
					try {
						if (client) await sayHello(client);
						return await mesh.meshStatus(client);
					} finally {
						client?.close();
					}
				}
				case "on": {
					const code = await mesh.meshOnCommand(args);
					if (code === 0) {
						const { readPluginsFileAsync, writePluginsFileAsync } =
							await import("../../config.ts");
						const file = await readPluginsFileAsync();
						const prev = file.plugins.mesh ?? {};
						file.plugins.mesh = {
							...prev,
							source: "builtin",
							enabled: true,
							config: { ...(prev.config ?? {}), active: true },
						};
						await writePluginsFileAsync(file);
						const client = await runningClient();
						try {
							if (client) {
								await sayHello(client);
								await client
									.call("plugins.reload", { id: "mesh" })
									.catch(() => {});
							}
						} finally {
							client?.close();
						}
					}
					return code;
				}
				case "off": {
					const code = await mesh.meshOffCommand(args);
					if (code === 0 && !args.includes("--dry-run")) {
						const { readPluginsFileAsync, writePluginsFileAsync } =
							await import("../../config.ts");
						const file = await readPluginsFileAsync();
						const prev = file.plugins.mesh ?? {};
						file.plugins.mesh = {
							...prev,
							source: "builtin",
							enabled: false,
							config: { ...(prev.config ?? {}), active: false },
						};
						await writePluginsFileAsync(file);
						const client = await runningClient();
						try {
							if (client) {
								await sayHello(client);
								await client
									.call("plugins.disable", { id: "mesh" })
									.catch(() => {});
							}
						} finally {
							client?.close();
						}
					}
					return code;
				}
				case "list":
				case "allow":
				case "deny":
				case "forget":
				case "owner": {
					const { poolCommand } = await import("../../../pool-cli.ts");
					try {
						return await withOperatorClient((c) =>
							poolCommand(c, [verb, ...args]),
						);
					} catch (e) {
						fail((e as Error).message);
					}
					return 1;
				}
				case "help":
				case "--help":
				case "-h":
					console.log(mesh.MESH_HELP);
					return 0;
				default:
					fail(`unknown mesh command "${verb}". Run pulsar mesh help.`);
			}
		},
	},
];

export const meshCliPlugin = definePlugin({
	id: "mesh",
	name: "Pulsar Agent Mesh",
	commands: meshCommands,
});
