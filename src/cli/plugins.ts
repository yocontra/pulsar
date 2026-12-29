import { localOrRemoteAppUrl } from "../net/config.ts";
import { daemonPluginList } from "../plugins/cli-dispatch.ts";
import { readPluginsFileAsync, resolvePluginPlan } from "../plugins/config.ts";
import {
	configurePlugin,
	installPlugin,
	setPluginEnabled,
	setRootUiPlugin,
	uninstallPlugin,
} from "../plugins/manager.ts";
import { style } from "../style.ts";
import { fail, failUsage, outJson } from "./shared.ts";

export async function runPluginCli(rest: string[]): Promise<void> {
	const [sub = "list", ...args] = rest;
	const json = args.includes("--json");
	const cleanArgs = args.filter((a) => a !== "--json");

	switch (sub) {
		case "list":
		case "ls": {
			const file = await readPluginsFileAsync();
			const plan = resolvePluginPlan(file);
			const live = await daemonPluginList();
			const liveMap = new Map((live?.plugins ?? []).map((p) => [p.id, p]));
			const rows = plan.plugins.map((p) => {
				const l = liveMap.get(p.id);
				const state = l?.status.state ?? (p.enabled ? "enabled" : "disabled");
				const isRoot = (plan.rootUi ?? "web") === p.id;
				return {
					id: p.id,
					source: p.source.kind,
					enabled: p.enabled,
					state,
					rootUi: isRoot,
					...(l?.status.error ? { error: l.status.error } : {}),
				};
			});
			const text = rows.length
				? style
						.columns(
							rows.map((r) => [
								style.bold(r.id),
								style.dim(r.source),
								r.enabled ? style.ok(r.state) : style.dim("disabled"),
								r.rootUi ? style.dim("(root /)") : "",
								r.error ? style.err(r.error) : "",
							]),
						)
						.join("\n")
				: "No plugins configured.";
			outJson({ rootUi: plan.rootUi ?? "web", items: rows }, json, text);
			return;
		}

		case "install":
		case "add": {
			const spec = cleanArgs[0];
			if (!spec) failUsage("plugin");
			const res = await installPlugin(spec);
			console.log(
				`${style.ok("Installed")} ${style.bold(res.id)} (${res.source})${res.reloaded ? " · reloaded daemon" : ""}`,
			);
			return;
		}

		case "uninstall":
		case "remove":
		case "rm": {
			const id = cleanArgs[0];
			if (!id) failUsage("plugin");
			const res = await uninstallPlugin(id);
			if (!res.removed) fail(`plugin "${id}" is not installed`);
			console.log(
				`${style.ok("Removed")} ${style.bold(id)}${res.reloaded ? " · reloaded daemon" : ""}`,
			);
			return;
		}

		case "enable": {
			const id = cleanArgs[0];
			if (!id) failUsage("plugin");
			await setPluginEnabled(id, true);
			console.log(`${style.ok("Enabled")} ${style.bold(id)}`);
			return;
		}

		case "disable": {
			const id = cleanArgs[0];
			if (!id) failUsage("plugin");
			await setPluginEnabled(id, false);
			console.log(`${style.ok("Disabled")} ${style.bold(id)}`);
			return;
		}

		case "ui": {
			const target = cleanArgs[0];
			if (!target) {
				const file = await readPluginsFileAsync();
				const plan = resolvePluginPlan(file);
				console.log(plan.rootUi === null ? "none" : (plan.rootUi ?? "web"));
				return;
			}
			const next = target === "none" ? null : target;
			await setRootUiPlugin(next);
			console.log(
				next === null
					? `${style.ok("Root UI cleared")} (no plugin owns /)`
					: `${style.ok("Root UI set to")} ${style.bold(next)}`,
			);
			return;
		}

		case "open": {
			const id = cleanArgs[0];
			if (!id) failUsage("plugin");
			const r = await localOrRemoteAppUrl();
			if ("reason" in r) fail(r.reason);
			const url = `${r.url.replace(/\/+$/, "")}/p/${encodeURIComponent(id)}/`;
			const { runCommand } = await import("../setup/service.ts");
			const opener =
				process.platform === "darwin"
					? "open"
					: process.platform === "win32"
						? "explorer"
						: "xdg-open";
			const opened = await runCommand(opener, [url]);
			console.log(
				opened.ok
					? `${style.ok("Opened")} ${style.url(url)}`
					: `Open ${style.url(url)}`,
			);
			return;
		}

		case "config": {
			const [id, key, val] = cleanArgs;
			if (!id) failUsage("plugin");
			const cfg = await configurePlugin(id, key, val);
			console.log(JSON.stringify(cfg, null, 2));
			return;
		}

		case "info": {
			const id = cleanArgs[0];
			if (!id) failUsage("plugin");
			const file = await readPluginsFileAsync();
			const plan = resolvePluginPlan(file);
			const p = plan.plugins.find((x) => x.id === id);
			if (!p) fail(`plugin "${id}" not found`);
			const live = await daemonPluginList();
			const status = live?.plugins.find((x) => x.id === id)?.status ?? null;
			outJson(
				{ ...p, status },
				json,
				JSON.stringify({ ...p, status }, null, 2),
			);
			return;
		}

		default:
			failUsage("plugin", `unknown plugin command "${sub}"`);
	}
}
