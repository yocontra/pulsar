import { homedir } from "node:os";
import { join } from "node:path";
import {
	jsonAction,
	mcpCommand,
	skillFor,
	tomlSectionAction,
} from "../setup-kit/actions.ts";
import {
	editJson,
	exists,
	getPath,
	readJsonc,
	tilde,
	tomlSection,
	which,
} from "../setup-kit/files.ts";
import type { HarnessDriver } from "./types.ts";

const grokDir = (home = homedir()) => join(home, ".grok");
const grokConfig = (home = homedir()) => join(grokDir(home), "config.toml");

const museDir = (home = homedir()) =>
	join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "muse");
const museSettings = (home = homedir()) => join(museDir(home), "settings.json");

const geminiDir = (home = homedir()) => join(home, ".gemini");
const geminiSettings = (home = homedir()) =>
	join(geminiDir(home), "settings.json");

export const grok: Partial<HarnessDriver> & Pick<HarnessDriver, "id"> = {
	id: "grok",
	setup: {
		detect: (path) => !!which("grok", path) || exists(grokDir()),
		configured: () => !!tomlSection(grokConfig(), "mcp_servers.pulsar"),
		plan: (ctx) => [
			...(ctx.mcp
				? [
						tomlSectionAction(
							"grok",
							grokConfig(),
							"mcp_servers.pulsar",
							{
								command: JSON.stringify(ctx.node),
								args: JSON.stringify([ctx.cli, "mcp"]),
								env: '{ PULSAR_HARNESS = "grok" }',
								tool_timeout_sec: "1900",
							},
							`set [mcp_servers.pulsar] in ${tilde(grokConfig())}`,
							"mcp",
						),
					]
				: []),
			...skillFor("grok", join(grokDir(), "skills"), ctx),
		],
	},
};

export const museCode: Partial<HarnessDriver> & Pick<HarnessDriver, "id"> = {
	id: "muse-code",
	setup: {
		detect: (path) => !!which("muse", path) || exists(museDir()),
		configured: () =>
			!!getPath(readJsonc(museSettings()), ["mcpServers", "pulsar"]),
		plan: (ctx) => [
			...(ctx.mcp
				? [
						{
							client: "muse-code",
							kind: "mcp" as const,
							describe: `ensure schema_version and set mcpServers.pulsar in ${tilde(museSettings())}`,
							apply: () => {
								const file = museSettings();
								if (getPath(readJsonc(file, true), ["schema_version"]) !== 1)
									editJson(file, ["schema_version"], 1);
								editJson(file, ["mcpServers", "pulsar"], {
									...mcpCommand(ctx),
									env: { PULSAR_HARNESS: "muse-code" },
								});
							},
							undo: {
								type: "json" as const,
								file: museSettings(),
								path: ["mcpServers", "pulsar"],
							},
							check: () => {
								const data = readJsonc(museSettings(), true);
								const entry = getPath(data, ["mcpServers", "pulsar"]) as
									| Record<string, unknown>
									| undefined;
								const want = mcpCommand(ctx);
								return (
									getPath(data, ["schema_version"]) === 1 &&
									entry?.command === want.command &&
									JSON.stringify(entry?.args) === JSON.stringify(want.args)
								);
							},
						},
					]
				: []),
			...skillFor("muse-code", join(museDir(), "skills"), ctx),
		],
	},
};

export const gemini: Partial<HarnessDriver> & Pick<HarnessDriver, "id"> = {
	id: "gemini",
	setup: {
		// Do not detect bare ~/.gemini because Antigravity creates it too.
		detect: (path) => !!which("gemini", path) || exists(geminiSettings()),
		configured: () =>
			!!getPath(readJsonc(geminiSettings()), ["mcpServers", "pulsar"]),
		plan: (ctx) => [
			...(ctx.mcp
				? [
						jsonAction(
							"gemini",
							geminiSettings(),
							["mcpServers", "pulsar"],
							{
								...mcpCommand(ctx),
								env: { PULSAR_HARNESS: "gemini" },
							},
							"mcp",
						),
					]
				: []),
			...skillFor("gemini", join(geminiDir(), "skills"), ctx),
		],
	},
};
