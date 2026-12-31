import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lsofSections } from "../src/harnesses/antigravity-ident.ts";
import { findHarnessAncestor } from "../src/harnesses/index.ts";
import { processRow } from "../src/processes.ts";
import { restoreEnv } from "./helpers.ts";

const posix = process.platform !== "win32";
const saved = { ps: process.env.PULSAR_PS, home: process.env.PULSAR_HOME };
let dir = "";
const calls = () =>
	existsSync(join(dir, "calls"))
		? readFileSync(join(dir, "calls"), "utf8").trim().split("\n")
		: [];

/** A `ps` that logs its arguments and answers from a table. */
function fakePs(rows: Array<[number, number, string]>, selects = true) {
	const path = join(dir, "ps");
	writeFileSync(
		path,
		`#!/bin/sh
echo "$*" >> "${dir}/calls"
last=""; for a in "$@"; do last="$a"; done
case "$*" in *" -p "*) ${selects ? "" : "exit 1;"} ids=",$last,";; *) ids=all;; esac
while read -r pid ppid args; do
	case "$ids" in all|*",$pid,"*) echo "$pid $ppid $args";; esac
done <<'ROWS'
${rows.map((r) => r.join(" ")).join("\n")}
ROWS
`,
	);
	chmodSync(path, 0o755);
	process.env.PULSAR_PS = path;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pulsar-ancestry-"));
	process.env.PULSAR_HOME = dir;
});
afterEach(() => {
	restoreEnv("PULSAR_PS", saved.ps);
	restoreEnv("PULSAR_HOME", saved.home);
	rmSync(dir, { recursive: true, force: true });
});

const CURSOR = "/Applications/Cursor.app/Contents/MacOS/Cursor";
const TREE: Array<[number, number, string]> = [
	[900, 800, "node pulsar list"],
	[800, 700, "zsh -c pulsar list"],
	[700, 600, "claude --resume"],
	[600, 500, "zsh"],
	[500, 1, CURSOR],
];
const agent = { harness: "claude", pid: 700, host: "cursor" };

test.if(posix)(
	"a repeated lookup reads only the way to the agent",
	async () => {
		fakePs(TREE);
		expect(await findHarnessAncestor(900)).toEqual(agent);
		expect(calls()).toHaveLength(5);
		fakePs([[901, 801, "node pulsar inbox"], [801, 700, "zsh -c x"], ...TREE]);
		expect(await findHarnessAncestor(901)).toEqual(agent);
		expect(calls()).toHaveLength(8);
		// A list of IDs is slower than a list of every process on macOS.
		for (const call of calls()) expect(call).toMatch(/-p \d+$/);
	},
);

test.if(posix)("a saved agent PID that is reused is read again", async () => {
	fakePs(TREE);
	await findHarnessAncestor(900);
	fakePs([
		[900, 800, "node pulsar list"],
		[800, 700, "zsh -c pulsar list"],
		[700, 650, "codex"],
		[650, 1, "zsh"],
	]);
	expect(await findHarnessAncestor(900)).toEqual({
		harness: "codex",
		pid: 700,
	});
	fakePs([
		[900, 800, "node pulsar list"],
		[800, 700, "zsh"],
		[700, 1, "vim"],
	]);
	expect(await findHarnessAncestor(900)).toBeNull();
});

test.if(posix)(
	"a parent that exits during the walk saves no answer",
	async () => {
		fakePs(TREE.slice(0, 3));
		expect(await findHarnessAncestor(900)).toEqual({
			harness: "claude",
			pid: 700,
		});
		fakePs(TREE);
		expect(await findHarnessAncestor(900)).toEqual(agent);
	},
);

test.if(posix)(
	"damaged saved data and a ps without -p still find the agent",
	async () => {
		writeFileSync(join(dir, "harness-hosts.json"), '{"not":"a list"');
		fakePs(TREE, false);
		// The usual call starts at this process, whose parent is known.
		fakePs([[process.ppid, 700, "zsh"], ...TREE], false);
		expect(await findHarnessAncestor(process.pid)).toEqual(agent);
		expect(calls().at(-1)).toContain("-axo");
	},
);

test.if(posix)("reads the real parent of this process", async () => {
	delete process.env.PULSAR_PS;
	const row = await processRow(process.ppid);
	expect(row?.pid).toBe(process.ppid);
	expect(row?.args).toEqual(expect.stringMatching(/\S/));
});

test("lsof output for several processes is split by process", () => {
	const out = lsofSections("p12\nfcwd\nn/a\nf3\nn/p99\np7\nfcwd\nn/b\n");
	expect([...out.keys()]).toEqual([12, 7]);
	expect(out.get(12)).toBe("p12\nfcwd\nn/a\nf3\nn/p99\n");
	expect(out.get(7)).toBe("p7\nfcwd\nn/b\n");
});

test.if(posix)(
	"a liveness read of several processes keeps start and arguments",
	async () => {
		const { readHosts } = await import("../src/service/liveness.ts");
		const child = Bun.spawn(["sleep", "30"]);
		try {
			const pids = [process.pid, child.pid];
			const many = (await readHosts(pids))!;
			const again = (await readHosts(pids))!;
			expect([...many.keys()].sort()).toEqual([...pids].sort());
			expect(again).toEqual(many);
			expect(many.get(child.pid)?.args).toBe("sleep 30");
			const one = (await readHosts([child.pid]))!;
			expect(one.get(child.pid)).toEqual(many.get(child.pid)!);
		} finally {
			child.kill();
			await child.exited;
		}
		expect((await readHosts([process.pid, child.pid]))!.has(child.pid)).toBe(
			false,
		);
	},
);
