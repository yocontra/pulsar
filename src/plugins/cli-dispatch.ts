import { pathToFileURL } from "node:url";
import { runningClient, sayHello, withOperatorClient } from "../cli/shared.ts";
import { localOrRemoteAppUrl } from "../net/config.ts";
import type { PluginCliContext, PluginCommand } from "../plugin-sdk.ts";
import { readPluginsFileAsync, resolvePluginPlan } from "./config.ts";
import { validateLoadedPlugin } from "./loader.ts";
import { readManifestCacheSync } from "./manager.ts";
import { ensurePulsarPluginResolver } from "./module-hook.ts";

async function openUrl(url: string): Promise<boolean> {
	const { runCommand } = await import("../setup/service.ts");
	const opener =
		process.platform === "darwin"
			? "open"
			: process.platform === "win32"
				? "explorer"
				: "xdg-open";
	const res = await runCommand(opener, [url]);
	return res.ok;
}

function makeCliContext(
	pluginId: string,
	config: Record<string, unknown>,
): PluginCliContext {
	return {
		pluginId: pluginId as never,
		config: Object.freeze({ ...config }),
		call: (method, params) => withOperatorClient((c) => c.call(method, params)),
		pluginUrl: async (targetId = pluginId) => {
			const r = await localOrRemoteAppUrl();
			if ("reason" in r) return null;
			const base = r.url.replace(/\/+$/, "");
			return `${base}/p/${encodeURIComponent(targetId)}/`;
		},
		openUrl,
	};
}

const loadWebCommands = async () =>
	(await import("./builtin/web/cli.ts")).webCommands;

const BUILTIN_COMMANDS: Record<
	"ui" | "qr" | "ssh" | "port",
	{ id: string; load: () => Promise<readonly PluginCommand[]> }
> = {
	ui: { id: "web", load: loadWebCommands },
	qr: { id: "web", load: loadWebCommands },
	ssh: {
		id: "ssh",
		load: async () => (await import("./builtin/ssh/cli.ts")).sshCommands,
	},
	port: {
		id: "ports",
		load: async () => (await import("./builtin/ports/cli.ts")).portsCommands,
	},
};

export async function runBuiltinPluginCommand(
	command: "ui" | "qr" | "mesh" | "ssh" | "port",
	rest: string[],
): Promise<number> {
	const file = await readPluginsFileAsync();
	const plan = resolvePluginPlan(file);

	if (command !== "mesh") {
		const { id, load } = BUILTIN_COMMANDS[command];
		const plugin = plan.plugins.find((p) => p.id === id);
		if (!plugin?.enabled) {
			console.error(
				`The "${id}" plugin is disabled. Enable it with \`pulsar plugin enable ${id}\`.`,
			);
			return 1;
		}
		const cmd = (await load()).find((c) => c.name === command);
		if (!cmd) return 1;
		return (await cmd.run(rest, makeCliContext(id, plugin.config))) ?? 0;
	}

	// command === "mesh": keep management verbs (status, on, help, --help, -h)
	// always reachable so disabling `mesh` never locks out the operator.
	const verb = rest[0];
	const managementVerb =
		verb === undefined ||
		verb === "status" ||
		verb === "on" ||
		verb === "off" ||
		verb === "help" ||
		verb === "--help" ||
		verb === "-h";
	const mesh = plan.plugins.find((p) => p.id === "mesh");
	if (!mesh?.enabled && !managementVerb) {
		console.error(
			`The "mesh" plugin is disabled. Enable it with \`pulsar mesh on\` or \`pulsar plugin enable mesh\`.`,
		);
		return 1;
	}
	const { meshCommands } = await import("./builtin/mesh/cli.ts");
	const cmd = meshCommands[0]!;
	return (await cmd.run(rest, makeCliContext("mesh", mesh?.config ?? {}))) ?? 0;
}

export async function tryRunThirdPartyCommand(
	command: string,
	rest: string[],
): Promise<{ handled: boolean; code: number }> {
	const cache = readManifestCacheSync();
	if (cache.commands.length === 0) return { handled: false, code: 0 };

	let targetPlugin: string | null = null;
	let targetCmd = command;
	if (command.includes(":")) {
		const [pid, name] = command.split(":", 2);
		targetPlugin = pid ?? null;
		targetCmd = name ?? "";
	}

	const match = cache.commands.find(
		(c) =>
			(!targetPlugin || c.pluginId === targetPlugin) &&
			(c.name === targetCmd || c.alias === targetCmd),
	);
	if (!match?.entryPath) return { handled: false, code: 0 };

	const file = await readPluginsFileAsync();
	const cfg = file.plugins[match.pluginId]?.config ?? {};
	if (rest.includes("--help") || rest.includes("-h")) {
		console.log(match.usage);
		return { handled: true, code: 0 };
	}

	ensurePulsarPluginResolver();
	const mod = await import(pathToFileURL(match.entryPath).href);
	const plugin = validateLoadedPlugin(mod, match.pluginId);
	const cmd: PluginCommand | undefined = (plugin.commands ?? []).find(
		(c) => c.name === match.name,
	);
	if (!cmd) return { handled: false, code: 0 };

	// Verify daemon connection if command calls RPCs lazily inside run().
	const code = (await cmd.run(rest, makeCliContext(match.pluginId, cfg))) ?? 0;
	return { handled: true, code };
}

export async function daemonPluginList() {
	const client = await runningClient();
	if (!client) return null;
	try {
		await sayHello(client);
		return await client.call<{
			plugins: Array<{
				id: string;
				name: string;
				version?: string;
				source: string;
				enabled: boolean;
				status: { state: string; error?: string };
			}>;
		}>("plugins.list");
	} catch {
		return null;
	} finally {
		client.close();
	}
}
