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
	test("worktreeRoot accepts subdirs, ignores bare/missing/relative & GIT_DIR overrides", async () => {
		const repo = gitRepo();
		mkdirSync(join(repo, "sub"));
		expect(await worktreeRoot(join(repo, "sub"))).toBe(
			realpathSync.native(repo),
		);
		for (const p of ["relative/path", join(repo, "missing"), tmpFolder()])
			expect(await worktreeRoot(p)).toBeNull();
		const bare = tmpFolder();
		g(bare, "init", "-q", "--bare");
		expect(await worktreeRoot(bare)).toBeNull();
		expect(await runGit(bare, ["status"])).toMatchObject({
			ok: false,
			code: "not_a_worktree",
		});

		const other = gitRepo();
		const saved = { dir: process.env.GIT_DIR, wt: process.env.GIT_WORK_TREE };
		process.env.GIT_DIR = join(other, ".git");
		process.env.GIT_WORK_TREE = other;
		try {
			writeFileSync(join(repo, "new.txt"), "x\n");
			const r = await runGit(repo, ["status", "--porcelain"]);
			expect(r.ok).toBe(true);
			if (r.ok) {
				expect(r.root).toBe(realpathSync.native(repo));
				expect(r.stdout).toContain("new.txt");
			}
		} finally {
			if (saved.dir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved.dir;
			if (saved.wt === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = saved.wt;
		}
	});

	test("runGit commits literal paths, reports errors, runs hooks & times out cleanly", async () => {
		const repo = gitRepo();
		writeFileSync(join(repo, "a.txt"), "changed\n");
		writeFileSync(join(repo, "[a].txt"), "glob\n");
		expect((await runGit(repo, ["add", "--", "[a].txt"])).ok).toBe(true);
		const staged = await runGit(repo, ["diff", "--cached", "--name-only"]);
		expect(staged.ok && staged.stdout.trim()).toBe("[a].txt");
		expect(
			await runGit(
				repo,
				["-c", "commit.gpgsign=false", "commit", "-q", "-m", "add star"],
				{ env: ID },
			),
		).toMatchObject({ ok: true });
		expect(g(repo, "log", "-1", "--format=%s").trim()).toBe("add star");

		const fail = await runGit(repo, ["checkout", "no-such-branch"]);
		expect(fail).toMatchObject({ ok: false, code: "failed", exitCode: 1 });
		if (!fail.ok) {
			expect(fail.stderr).toContain("no-such-branch");
			expect(fail.message).toMatch(/^error: .*no-such-branch/);
		}

		g(repo, "add", "a.txt");
		const empty = await runGit(repo, ["-c", "commit.gpgsign=false", "commit"], {
			env: ID,
			timeoutMs: 20_000,
		});
		expect(empty).toMatchObject({ ok: false, code: "failed" });
		if (!empty.ok) expect(empty.stderr).toMatch(/empty commit message/i);

		const marker = join(tmpFolder(), "hook-ran");
		script(join(repo, ".git", "hooks"), "pre-commit", `echo yes > '${marker}'`);
		writeFileSync(join(repo, "a.txt"), "hooked\n");
		g(repo, "add", "a.txt");
		expect(
			(
				await runGit(
					repo,
					["-c", "commit.gpgsign=false", "commit", "-q", "-m", "h"],
					{ env: ID },
				)
			).ok,
		).toBe(true);
		expect(readFileSync(marker, "utf8").trim()).toBe("yes");

		const held = join(tmpFolder(), "held");
		script(
			join(repo, ".git", "hooks"),
			"pre-commit",
			`[ -e .git/index.lock ] && echo yes > '${shPath(held)}'; sleep 30`,
		);
		writeFileSync(join(repo, "a.txt"), "slow\n");
		const t0 = Date.now();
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
		expect(timed).toMatchObject({ ok: false, code: "timeout" });
		expect(readFileSync(held, "utf8").trim()).toBe("yes");
		expect(Date.now() - t0).toBeLessThan(15_000);
		if (process.platform === "win32")
			rmSync(join(repo, ".git", "index.lock"), { force: true });
		else expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
		expect((await runGit(repo, ["reset", "-q"])).ok).toBe(true);
	}, 20_000);

	test("writes to one worktree serialize in FIFO order", async () => {
		const repo = tmpFolder();
		g(repo, "init", "-q");
		const root = realpathSync(repo);
		const dir = tmpFolder();
		const log = join(dir, "order");
		const hook = script(
			dir,
			"write",
			`set -e\nmkdir '${shPath(dir)}/busy'\necho "start $1" >> '${shPath(log)}'\ngit status --porcelain\necho "end $1" >> '${shPath(log)}'\nrmdir '${shPath(dir)}/busy'`,
		);
		const results = await Promise.all(
			["1", "2", "3"].map((id) =>
				runGit(repo, ["-c", `alias.write=!${shPath(hook)}`, "write", id], {
					root,
				}),
			),
		);
		for (const r of results) expect(r.ok).toBe(true);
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
			GIT_INDEX_FILE: "/elsewhere/index",
			GIT_OPTIONAL_LOCKS: "0",
		});
		expect(env).toMatchObject({
			GIT_TERMINAL_PROMPT: "0",
			GCM_INTERACTIVE: "never",
			SSH_ASKPASS_REQUIRE: "never",
			GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
			GIT_EDITOR: "true",
			GH_PROMPT_DISABLED: "1",
		});
		expect(env.GIT_DIR).toBeUndefined();
		expect(env.GIT_INDEX_FILE).toBeUndefined();
		expect(env.GIT_OPTIONAL_LOCKS).toBeUndefined();
		expect(safeGitEnv("read").GIT_OPTIONAL_LOCKS).toBe("0");
		const askpass = env.GIT_ASKPASS!;
		expect(existsSync(askpass)).toBe(true);
		expect(() =>
			execFileSync(askpass, ["Password for x:"], { encoding: "utf8" }),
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
		expect(argv).toContain("-o Foo=bar");
		expect(argv).toContain("-o BatchMode=yes");
		expect(argv).toContain("example.invalid");

		const gh = join(dir, "gh");
		writeFileSync(
			gh,
			`#!${process.execPath}\nconsole.log(\`cwd=\${process.cwd()} prompt=\${process.env.GH_PROMPT_DISABLED} term=\${process.env.GIT_TERMINAL_PROMPT} args=\${process.argv.slice(2).join(" ")}\`);\n`,
		);
		chmodSync(gh, 0o755);
		const path = process.env.PATH;
		process.env.PATH = `${dir}${delimiter}${path}`;
		try {
			const r = await runGh(join(repo), ["pr", "view", "--json", "state"], {
				mode: "read",
			});
			expect(r.ok).toBe(true);
			if (r.ok)
				expect(r.stdout.trim()).toBe(
					`cwd=${realpathSync.native(repo)} prompt=1 term=0 args=pr view --json state`,
				);
		} finally {
			process.env.PATH = path;
		}
		expect(await runGh(tmpFolder(), ["pr", "view"])).toMatchObject({
			ok: false,
			code: "not_a_worktree",
		});
	});
});
