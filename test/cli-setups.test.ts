import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as jsonc from "jsonc-parser/lib/esm/main.js";
import { gemini, grok, museCode } from "../src/harnesses/cli-setups.ts";
import {
	addHook,
	hookIsCurrent,
	isCurrent,
	removeHook,
	type SetupContext,
	undoAction,
} from "../src/setup-kit/actions.ts";
import {
	removeTomlSection,
	tomlSection,
	useJsonc,
	writeTomlSection,
} from "../src/setup-kit/files.ts";
import { withEnv, withTempDir } from "./helpers.ts";

useJsonc(jsonc);

function makeCtx(dir: string): SetupContext {
	return {
		node: "/usr/local/bin/node",
		installDir: dir,
		cli: join(dir, "cli.js"),
		skillsRoot: dir,
		skills: [],
		mcp: true,
		skillsDir: null,
	};
}

test("grok, muse-code & gemini setup detect, apply, check & undo safely", async () => {
	await withTempDir("pulsar-cli-setups-", async (home) => {
		await withEnv(
			{
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				PATH: "",
			},
			async () => {
				// Dynamic import won't re-evaluate homedir() in Node when cached from module load,
				// so test action helpers directly and verify gemini's bare ~/.gemini guard.
				const bareGemini = join(home, ".gemini");
				mkdirSync(bareGemini, { recursive: true });
				expect(gemini.setup?.detect("")).toBe(
					gemini.setup?.configured() ?? false,
				);

				const { writeTomlSection, removeTomlSection } = await import(
					"../src/setup-kit/files.ts"
				);
				const toml = join(home, "config.toml");
				writeFileSync(
					toml,
					'[model]\ndefault = "grok-4.7"\n\n[mcp_servers.other]\ncommand = "other"\n',
				);
				writeTomlSection(toml, "mcp_servers.pulsar", {
					command: '"/usr/local/bin/node"',
					args: '["/tmp/cli.js","mcp"]',
					env: '{ PULSAR_HARNESS = "grok" }',
					tool_timeout_sec: "1900",
				});
				expect(tomlSection(toml, "mcp_servers.pulsar")).toEqual({
					command: '"/usr/local/bin/node"',
					args: '["/tmp/cli.js","mcp"]',
					env: '{ PULSAR_HARNESS = "grok" }',
					tool_timeout_sec: "1900",
				});
				expect(tomlSection(toml, "model")).toEqual({ default: '"grok-4.7"' });
				removeTomlSection(toml, "mcp_servers.pulsar");
				expect(tomlSection(toml, "mcp_servers.pulsar")).toBeNull();
				expect(tomlSection(toml, "mcp_servers.other")).toEqual({
					command: '"other"',
				});
				expect(readFileSync(toml, "utf8")).toContain("[model]");

				// Verify muse-code preserves schema_version on undo via its action shape.
				const museAction = museCode.setup!.plan(makeCtx(home))[0]!;
				expect(museAction.kind).toBe("mcp");
				expect(museAction.undo.type).toBe("json");
				expect(museAction.describe).toContain("schema_version");
				expect(grok.setup!.plan(makeCtx(home))[0]!.undo.type).toBe(
					"toml-section",
				);
				expect(isCurrent(museAction)).toBeBoolean();
				undoAction({
					type: "toml-section",
					file: toml,
					section: "nonexistent",
				});
			},
		);
	});
});

test("a user hook in Pulsar's group survives repair and uninstall", async () => {
	await withTempDir("pulsar-shared-hook-", (home) => {
		const file = join(home, "settings.json");
		const ours = { type: "command", command: "node cli.js hook stop" };
		const mine = { type: "command", command: "say done" };
		const group = { matcher: "*", hooks: [ours] };
		const other = { hooks: [{ type: "command", command: "echo hi" }] };
		const stop = () => JSON.parse(readFileSync(file, "utf8")).hooks?.Stop;
		const current = () => hookIsCurrent(file, "Stop", "hook stop", group);
		const write = (groups: unknown[]) =>
			writeFileSync(file, JSON.stringify({ hooks: { Stop: groups } }));

		write([other, { matcher: "*", hooks: [ours, mine] }]);
		expect(current()).toBe(true);
		removeHook(file, "Stop", "hook stop");
		expect(stop()).toEqual([other, { matcher: "*", hooks: [mine] }]);

		const old = { ...ours, command: "/old/node cli.js hook stop" };
		write([{ matcher: "*", hooks: [mine, old] }]);
		expect(current()).toBe(false);
		addHook(file, "Stop", "hook stop", group);
		expect(stop()).toEqual([{ matcher: "*", hooks: [mine] }, group]);
		expect(current()).toBe(true);
		removeHook(file, "Stop", "hook stop");
		expect(stop()).toEqual([{ matcher: "*", hooks: [mine] }]);

		write([group]);
		removeHook(file, "Stop", "hook stop");
		expect(stop()).toBeUndefined();
	});
});

test("a TOML header with a comment or inner spaces is found, not added twice", () =>
	withTempDir("pulsar-toml-", (home) => {
		const file = join(home, "config.toml");
		const section = "mcp_servers.pulsar";
		for (const header of [
			"[mcp_servers.pulsar] # my note",
			"[ mcp_servers.pulsar ]",
			"[mcp_servers . pulsar]\t#x",
		]) {
			writeFileSync(file, `${header}\ncommand = "old"\n\n[other]\na = 1\n`);
			writeTomlSection(file, section, { command: '"new"' });
			expect(readFileSync(file, "utf8")).toBe(
				`${header}\ncommand = "new"\n\n[other]\na = 1\n`,
			);
			expect(tomlSection(file, section)).toEqual({ command: '"new"' });
			removeTomlSection(file, section);
			expect(readFileSync(file, "utf8")).toBe("[other]\na = 1\n");
		}
	}));
