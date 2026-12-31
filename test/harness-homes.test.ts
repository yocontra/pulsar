import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withTempDir } from "./helpers.ts";

const module = (name: string) =>
	JSON.stringify(
		new URL(`../src/harnesses/${name}.ts`, import.meta.url).pathname,
	);

// The home folder of a process is fixed at its start, so this needs a new one.
const READ = `
const { configDir } = await import(${module("claude-ident")});
const { searchCodexNames } = await import(${module("codex-names")});
const { opencodeDbPath } = await import(${module("opencode-transcript")});
const { usageSources } = await import(${module("../usage/sources")});
console.log(JSON.stringify({
	names: (await searchCodexNames(["build"])).map((row) => row.name),
	claude: configDir(),
	opencode: opencodeDbPath(),
	codexUsage: usageSources.codex.root(),
}));
`;

test.skipIf(process.platform === "win32")(
	"an empty home variable means the default folder",
	() =>
		withTempDir("harness-homes-", async (dir) => {
			const home = await realpath(dir);
			await mkdir(join(home, ".codex"));
			await writeFile(
				join(home, ".codex", "session_index.jsonl"),
				`${JSON.stringify({ id: "t1", thread_name: "Fix the build" })}\n`,
			);
			const out = execFileSync(process.execPath, ["-e", READ], {
				cwd: home,
				encoding: "utf8",
				env: {
					PATH: process.env.PATH,
					HOME: home,
					PULSAR_HOME: join(home, "state"),
					CODEX_HOME: "",
					CLAUDE_CONFIG_DIR: "",
					XDG_DATA_HOME: "",
				},
			});
			expect(JSON.parse(out)).toEqual({
				names: ["Fix the build"],
				claude: join(home, ".claude"),
				opencode: join(home, ".local/share/opencode/opencode.db"),
				codexUsage: join(home, ".codex/sessions"),
			});
		}),
);
