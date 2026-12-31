import {
	fail,
	runningClient,
	sayHello,
	withOperatorClient,
} from "../../../cli/shared.ts";
import type { PluginCommand } from "../../../plugin-sdk.ts";

/** Saves the plugin state, then tells a daemon that runs. */
async function setMeshPlugin(
	active: boolean,
	method: "plugins.reload" | "plugins.disable",
): Promise<void> {
	const { readPluginsFileAsync, writePluginsFileAsync } = await import(
		"../../config.ts"
	);
	const file = await readPluginsFileAsync();
	const prev = file.plugins.mesh ?? {};
	file.plugins.mesh = {
		...prev,
		source: "builtin",
		enabled: active,
		config: { ...(prev.config ?? {}), active },
	};
	await writePluginsFileAsync(file);
	const client = await runningClient();
	try {
		if (client) {
			await sayHello(client);
			await client.call(method, { id: "mesh" }).catch(() => {});
		}
	} finally {
		client?.close();
	}
}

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
					if (code === 0) await setMeshPlugin(true, "plugins.reload");
					return code;
				}
				case "off": {
					const code = await mesh.meshOffCommand(args);
					if (code === 0 && !args.includes("--dry-run"))
						await setMeshPlugin(false, "plugins.disable");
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
