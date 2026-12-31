import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { standaloneSessions } from "../src/harnesses/standalone.ts";
import { freshProcessSnapshot } from "../src/processes.ts";
import { restoreEnv } from "./helpers.ts";

const posix = process.platform !== "win32";
const saved = {
	PATH: process.env.PATH,
	PULSAR_PS: process.env.PULSAR_PS,
	CODEX_HOME: process.env.CODEX_HOME,
};
const ID = "019b0000-0000-7000-8000-000000000001";
let dir = "";

/** One process with these arguments, which holds one Codex rollout open. */
async function holder(args: string) {
	const day = join(dir, "codex", "sessions", "2026", "12", "31");
	mkdirSync(day, { recursive: true });
	const rollout = join(day, `rollout-2026-12-31T00-00-00-${ID}.jsonl`);
	writeFileSync(
		rollout,
		`${JSON.stringify({ type: "session_meta", payload: { id: ID, cwd: "/work", source: "cli" } })}\n`,
	);
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const script = (path: string, text: string) =>
		writeFileSync(path, `#!/bin/sh\necho '${text}'\n`, { mode: 0o755 });
	script(join(dir, "ps"), `${process.pid} 1 ${args}`);
	// lsof prints the resolved path of an open file.
	script(join(bin, "lsof"), `p${process.pid}\nn${realpathSync(rollout)}`);
	process.env.PULSAR_PS = join(dir, "ps");
	process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
	await freshProcessSnapshot(0);
}

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pulsar-standalone-")));
	process.env.CODEX_HOME = join(dir, "codex");
});
afterEach(() => {
	for (const [key, value] of Object.entries(saved)) restoreEnv(key, value);
	rmSync(dir, { recursive: true, force: true });
});

test.if(posix)(
	"a Codex app-server with options before its command is not a standalone session",
	async () => {
		await holder("codex resume");
		expect(await standaloneSessions("codex")).toMatchObject([
			{ sessionId: ID, pid: process.pid, cwd: "/work" },
		]);
		await holder(
			"codex -c features.code_mode_host=true app-server --analytics",
		);
		expect(await standaloneSessions("codex")).toEqual([]);
	},
);

test.if(posix)(
	"a standalone session is found when the harness home is a symlink",
	async () => {
		await holder("codex resume");
		symlinkSync(join(dir, "codex"), join(dir, "link"));
		process.env.CODEX_HOME = join(dir, "link");
		expect(await standaloneSessions("codex")).toMatchObject([
			{ sessionId: ID },
		]);
	},
);
