import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { runGh, runGit, safeGitEnv, worktreeRoot } from "../src/git-write.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
const ID = {
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};
afterAll(cleanupRepos);

const shPath = (p: string) => p.replaceAll("\\", "/");
function script(dir: string, name: string, body: string) {
	const p = join(dir, name);
	writeFileSync(p, `#!/bin/sh\n${body}\n`);
	chmodSync(p, 0o755);
	return p;
}

describe("git-write worktree, serialization & safe env", () => {
	test("worktreeRoot accepts subdirs, ignores bare/missing & GIT_DIR overrides", async () => {
		const repo = gitRepo();
		const bare = tmpFolder();
		const other = gitRepo();
		mkdirSync(join(repo, "sub"));
		g(bare, "init", "-q", "--bare");
		expect([
			await worktreeRoot(join(repo, "sub")),
			await worktreeRoot("relative/path"),
			await worktreeRoot(tmpFolder()),
			await worktreeRoot(bare),
		]).toEqual([realpathSync.native(repo), null, null, null]);
		expect(await runGit(bare, ["status"])).toMatchObject({
			ok: false,
			code: "not_a_worktree",
		});

		const saved = { dir: process.env.GIT_DIR, wt: process.env.GIT_WORK_TREE };
		process.env.GIT_DIR = join(other, ".git");
		process.env.GIT_WORK_TREE = other;
		try {
			writeFileSync(join(repo, "new.txt"), "x\n");
			const r = await runGit(repo, ["status", "--porcelain"]);
			expect(r).toMatchObject({ ok: true, root: realpathSync.native(repo) });
			if (r.ok) expect(r.stdout).toContain("new.txt");
		} finally {
			if (saved.dir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved.dir;
			if (saved.wt === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = saved.wt;
		}
	});

	test("runGit commits literal paths, reports errors, runs hooks & times out cleanly", async () => {
		const repo = gitRepo();
		writeFileSync(join(repo, "[a].txt"), "glob\n");
		expect((await runGit(repo, ["add", "--", "[a].txt"])).ok).toBe(true);
		expect(
			(
				await runGit(
					repo,
					["-c", "commit.gpgsign=false", "commit", "-q", "-m", "add star"],
					{ env: ID },
				)
			).ok,
		).toBe(true);
		expect(g(repo, "log", "-1", "--format=%s").trim()).toBe("add star");
		expect(await runGit(repo, ["checkout", "no-such-branch"])).toMatchObject({
			ok: false,
			code: "failed",
			exitCode: 1,
		});

		const held = join(tmpFolder(), "held");
		script(
			join(repo, ".git", "hooks"),
			"pre-commit",
			`[ -e .git/index.lock ] && echo yes > '${shPath(held)}'; sleep 30`,
		);
		writeFileSync(join(repo, "a.txt"), "slow\n");
		const timed = await runGit(
			repo,
			[
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"-m",
				"slow",
				"--",
				"a.txt",
			],
			{ env: ID, timeoutMs: 1500 },
		);
		expect([timed.ok, readFileSync(held, "utf8").trim()]).toEqual([
			false,
			"yes",
		]);
		if (process.platform === "win32")
			rmSync(join(repo, ".git", "index.lock"), { force: true });
		else expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
	}, 20_000);

	test("writes to one worktree serialize in FIFO order", async () => {
		const repo = tmpFolder();
		const dir = tmpFolder();
		const log = join(dir, "order");
		g(repo, "init", "-q");
		const hook = script(
			dir,
			"write",
			`set -e\nmkdir '${shPath(dir)}/busy'\necho "start $1" >> '${shPath(log)}'\ngit status --porcelain\necho "end $1" >> '${shPath(log)}'\nrmdir '${shPath(dir)}/busy'`,
		);
		for (const r of await Promise.all(
			["1", "2", "3"].map((id) =>
				runGit(repo, ["-c", `alias.write=!${shPath(hook)}`, "write", id], {
					root: realpathSync(repo),
				}),
			),
		))
			expect(r.ok).toBe(true);
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
			"start 1",
			"end 1",
			"start 2",
			"end 2",
			"start 3",
			"end 3",
		]);
	});

	test("safeGitEnv disables prompts, preserves ssh batch mode & runGh runs in worktree", async () => {
		const env = safeGitEnv("write", "ssh", {
			PATH: "/usr/bin:/bin",
			GIT_DIR: "/elsewhere",
			GIT_OPTIONAL_LOCKS: "0",
		});
		expect(env).toMatchObject({
			GIT_TERMINAL_PROMPT: "0",
			GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
			GH_PROMPT_DISABLED: "1",
		});
		expect([
			env.GIT_DIR,
			env.GIT_OPTIONAL_LOCKS,
			safeGitEnv("read").GIT_OPTIONAL_LOCKS,
		]).toEqual([undefined, undefined, "0"]);
		expect(() =>
			execFileSync(env.GIT_ASKPASS!, ["Password for x:"], { encoding: "utf8" }),
		).toThrow();

		const repo = gitRepo();
		const dir = tmpFolder();
		const seen = join(dir, "argv");
		const fakeSsh = script(
			dir,
			"fake-ssh",
			`echo "$@" > '${shPath(seen)}'; exit 255`,
		);
		g(repo, "remote", "add", "origin", "git@example.invalid:o/r.git");
		g(repo, "config", "core.sshCommand", `${shPath(fakeSsh)} -o Foo=bar`);
		expect(
			await runGit(repo, ["push", "origin", "main"], { timeoutMs: 20_000 }),
		).toMatchObject({ ok: false, code: "failed" });
		const argv = readFileSync(seen, "utf8");
		expect([
			argv.includes("-o Foo=bar"),
			argv.includes("-o BatchMode=yes"),
		]).toEqual([true, true]);

		const gh = script(
			dir,
			"gh",
			`echo "cwd=$(pwd) prompt=$GH_PROMPT_DISABLED args=$*"`,
		);
		const path = process.env.PATH;
		process.env.PATH = `${dir}${delimiter}${path}`;
		try {
			expect(await runGh(repo, ["pr", "view"], { mode: "read" })).toMatchObject(
				{
					ok: true,
					stdout: `cwd=${realpathSync.native(repo)} prompt=1 args=pr view\n`,
				},
			);
		} finally {
			process.env.PATH = path;
			void gh;
		}
		expect(await runGh(tmpFolder(), ["pr", "view"])).toMatchObject({
			ok: false,
			code: "not_a_worktree",
		});
	});
});
