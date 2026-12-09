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

/**
 * The git runner for operator actions (src/git-write.ts), on temp repos
 * only: never the user's git config (GIT_CONFIG_GLOBAL=/dev/null).
 */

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

/** An executable script in a temp folder. */
function script(dir: string, name: string, body: string): string {
	const p = join(dir, name);
	writeFileSync(p, `#!/bin/sh\n${body}\n`);
	chmodSync(p, 0o755);
	return p;
}

describe("worktree check", () => {
	test("only an absolute path inside a worktree", async () => {
		const repo = gitRepo();
		mkdirSync(join(repo, "sub"));
		expect(await worktreeRoot(join(repo, "sub"))).toBe(
			realpathSync.native(repo),
		);
		expect(await worktreeRoot("relative/path")).toBeNull();
		expect(await worktreeRoot(join(repo, "missing"))).toBeNull();
		expect(await worktreeRoot(tmpFolder())).toBeNull();
		// A bare repo has no worktree.
		const bare = tmpFolder();
		g(bare, "init", "-q", "--bare");
		expect(await worktreeRoot(bare)).toBeNull();
		const r = await runGit(bare, ["status"]);
		expect(r).toMatchObject({ ok: false, code: "not_a_worktree" });
	});

	test("an inherited GIT_DIR / GIT_WORK_TREE does not redirect it", async () => {
		const repo = gitRepo();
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
});

describe("writes", () => {
	test("commit selected files; paths are literal", async () => {
		const repo = gitRepo();
		writeFileSync(join(repo, "a.txt"), "changed\n");
		// A glob that matches a.txt, and a name Windows allows too (`*` it does not).
		writeFileSync(join(repo, "[a].txt"), "a file named like a glob\n");
		const add = await runGit(repo, ["add", "--", "[a].txt"]);
		expect(add.ok).toBe(true);
		// Only the file literally named `[a].txt` was staged, not a.txt.
		const staged = await runGit(repo, ["diff", "--cached", "--name-only"]);
		expect(staged.ok && staged.stdout.trim()).toBe("[a].txt");
		const c = await runGit(
			repo,
			["-c", "commit.gpgsign=false", "commit", "-q", "-m", "add star"],
			{ env: ID },
		);
		expect(c).toMatchObject({ ok: true });
		expect(g(repo, "log", "-1", "--format=%s").trim()).toBe("add star");
	});

	test("a failure carries git's message, exit code and stderr", async () => {
		const repo = gitRepo();
		const r = await runGit(repo, ["checkout", "no-such-branch"]);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.code).toBe("failed");
		expect(r.exitCode).toBe(1);
		expect(r.stderr).toContain("no-such-branch");
		expect(r.message).toMatch(/^error: .*no-such-branch/);
	});

	test("no editor: a commit without a message fails instead of waiting", async () => {
		const repo = gitRepo();
		writeFileSync(join(repo, "a.txt"), "edited\n");
		g(repo, "add", "a.txt");
		const r = await runGit(repo, ["-c", "commit.gpgsign=false", "commit"], {
			env: ID,
			timeoutMs: 20_000,
		});
		expect(r).toMatchObject({ ok: false, code: "failed" });
		if (!r.ok) expect(r.stderr).toMatch(/empty commit message/i);
	});

	test("hooks run", async () => {
		const repo = gitRepo();
		const marker = join(tmpFolder(), "hook-ran");
		script(join(repo, ".git", "hooks"), "pre-commit", `echo yes > '${marker}'`);
		writeFileSync(join(repo, "a.txt"), "hooked\n");
		g(repo, "add", "a.txt");
		const r = await runGit(
			repo,
			["-c", "commit.gpgsign=false", "commit", "-q", "-m", "h"],
			{ env: ID },
		);
		expect(r.ok).toBe(true);
		expect(readFileSync(marker, "utf8").trim()).toBe("yes");
	});

	test("a hook past the timeout stops, with its children, and leaves no lock", async () => {
		const repo = gitRepo();
		const held = join(tmpFolder(), "held");
		// Notes that git holds the index lock while the hook runs, then hangs.
		script(
			join(repo, ".git", "hooks"),
			"pre-commit",
			`[ -e .git/index.lock ] && echo yes > '${shPath(held)}'; sleep 30`,
		);
		writeFileSync(join(repo, "a.txt"), "slow\n");
		const t0 = Date.now();
		// A commit of named files (what the app sends) takes the index lock.
		const r = await runGit(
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
		expect(r).toMatchObject({ ok: false, code: "timeout" });
		expect(readFileSync(held, "utf8").trim()).toBe("yes");
		// The hook's `sleep` held git's output open: it was stopped too.
		expect(Date.now() - t0).toBeLessThan(15_000);
		if (process.platform === "win32")
			rmSync(join(repo, ".git", "index.lock"), { force: true });
		else expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
		// The worktree takes the next write.
		const next = await runGit(repo, ["reset", "-q"]);
		expect(next.ok).toBe(true);
	}, 20_000);

	test("writes to one worktree run one at a time, in order", async () => {
		const repo = tmpFolder();
		g(repo, "init", "-q");
		const root = realpathSync(repo);
		const dir = tmpFolder();
		const log = join(dir, "order");
		// A competing write fails immediately if it enters an occupied hook.
		const hook = script(
			dir,
			"write",
			`set -e
mkdir '${shPath(dir)}/busy'
echo "start $1" >> '${shPath(log)}'
git status --porcelain
echo "end $1" >> '${shPath(log)}'
rmdir '${shPath(dir)}/busy'`,
		);
		// With the root known, all three calls enter the queue in request order.
		const runs = ["1", "2", "3"].map((id) =>
			runGit(repo, ["-c", `alias.write=!${shPath(hook)}`, "write", id], {
				root,
			}),
		);
		for (const result of await Promise.all(runs)) expect(result.ok).toBe(true);
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
			"start 1",
			"end 1",
			"start 2",
			"end 2",
			"start 3",
			"end 3",
		]);
	});
});

describe("no prompts", () => {
	test("the environment turns every prompt off", () => {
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
		// Writes take locks; reads next to a working agent don't.
		expect(env.GIT_OPTIONAL_LOCKS).toBeUndefined();
		expect(safeGitEnv("read").GIT_OPTIONAL_LOCKS).toBe("0");
		// The askpass program exists here and answers nothing, failing.
		const askpass = env.GIT_ASKPASS!;
		expect(existsSync(askpass)).toBe(true);
		let failed = false;
		try {
			execFileSync(askpass, ["Password for x:"], { encoding: "utf8" });
		} catch {
			failed = true;
		}
		expect(failed).toBe(true);
	});

	test("ssh runs in batch mode, keeping the operator's ssh command", async () => {
		const repo = gitRepo();
		const dir = tmpFolder();
		const seen = join(dir, "argv");
		const fakeSsh = script(
			dir,
			"fake-ssh",
			`echo "$@" > '${shPath(seen)}'; exit 255`,
		);
		g(repo, "remote", "add", "origin", "git@example.invalid:o/r.git");
		// core.sshCommand set by the operator: kept, with batch mode added.
		g(repo, "config", "core.sshCommand", `${shPath(fakeSsh)} -o Foo=bar`);
		const r = await runGit(repo, ["push", "origin", "main"], {
			timeoutMs: 20_000,
		});
		expect(r).toMatchObject({ ok: false, code: "failed" });
		const argv = readFileSync(seen, "utf8");
		expect(argv).toContain("-o Foo=bar");
		expect(argv).toContain("-o BatchMode=yes");
		expect(argv).toContain("example.invalid");
	});

	test("gh runs in the worktree with the same environment", async () => {
		const repo = gitRepo();
		const dir = tmpFolder();
		const gh = join(dir, "gh");
		writeFileSync(
			gh,
			`#!${process.execPath}
console.log(\`cwd=\${process.cwd()} prompt=\${process.env.GH_PROMPT_DISABLED} term=\${process.env.GIT_TERMINAL_PROMPT} args=\${process.argv.slice(2).join(" ")}\`);
`,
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
		const missing = await runGh(tmpFolder(), ["pr", "view"]);
		expect(missing).toMatchObject({ ok: false, code: "not_a_worktree" });
	});
});
