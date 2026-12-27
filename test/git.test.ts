import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitInfoAsync } from "../src/git.ts";
import { g } from "./git-repo.ts";
import { withTempDir } from "./helpers.ts";

describe("git identity", () => {
	test("a randomly named worktree reports the branch it pushes to", () =>
		withTempDir("pulsar-git-", async (base) => {
			const remote = join(base, "remote.git");
			const repo = join(base, "apparish");
			const wt = join(base, "wt-k3x9q");
			g(base, "init", "-q", "--bare", remote);
			g(base, "init", "-q", "-b", "main", repo);
			g(repo, "commit", "-q", "--allow-empty", "-m", "init");
			g(repo, "remote", "add", "origin", remote);
			g(repo, "push", "-q", "origin", "main");
			g(repo, "worktree", "add", "-q", "-b", "wt-k3x9q", wt);
			g(wt, "push", "-q", "origin", "wt-k3x9q:fix-1378");
			g(wt, "branch", "--set-upstream-to=origin/fix-1378");
			g(wt, "config", "push.default", "upstream");

			const info = await gitInfoAsync(wt);
			expect(info.project).toBe("apparish");
			expect(info.branch).toBe("fix-1378");
			expect(info.worktree).toBe("wt-k3x9q");
			expect(await gitInfoAsync(repo)).toEqual({
				project: "apparish",
				branch: "main",
				worktree: null,
			});
		}));

	test("without a push target, the local branch is used", () =>
		withTempDir("pulsar-git-", async (repo) => {
			g(repo, "init", "-q", "-b", "feature-x");
			expect((await gitInfoAsync(repo)).branch).toBe("feature-x");
		}));

	test("the daemon's lookup is cached until the repo's HEAD moves (also in a worktree)", () =>
		withTempDir("pulsar-git-", async (base) => {
			const repo = join(base, "cachetest");
			const wt = join(base, "wt");
			g(base, "init", "-q", "-b", "main", repo);
			g(repo, "commit", "-q", "--allow-empty", "-m", "init");
			g(repo, "worktree", "add", "-q", "-b", "wt-a", wt);
			expect((await gitInfoAsync(repo)).branch).toBe("main");
			expect((await gitInfoAsync(wt)).branch).toBe("wt-a");
			g(repo, "branch", "other");
			expect((await gitInfoAsync(repo)).branch).toBe("main");
			await new Promise((r) => setTimeout(r, 20));
			g(repo, "checkout", "-q", "other");
			g(wt, "checkout", "-q", "-b", "wt-b");
			expect((await gitInfoAsync(repo)).branch).toBe("other");
			expect((await gitInfoAsync(wt)).branch).toBe("wt-b");
		}));

	test("concurrent lookups of one folder share one git run", () =>
		withTempDir("pulsar-git-", async (repo) => {
			g(repo, "init", "-q", "-b", "solo");
			const all = await Promise.all(
				Array.from({ length: 5 }, () => gitInfoAsync(repo, { force: true })),
			);
			expect(new Set(all).size).toBe(1);
			expect(all[0]!.branch).toBe("solo");
		}));

	test("a usual clone and its worktree are read without starting Git", () =>
		withTempDir("pulsar-git-", async (base) => {
			const remote = join(base, "remote.git");
			const repo = join(base, "plain");
			const wt = join(base, "wt-plain");
			g(base, "init", "-q", "--bare", remote);
			g(base, "init", "-q", "-b", "main", repo);
			g(repo, "commit", "-q", "--allow-empty", "-m", "init");
			g(repo, "remote", "add", "origin", remote);
			g(repo, "push", "-q", "-u", "origin", "main");
			g(repo, "worktree", "add", "-q", "-b", "side", wt);
			mkdirSync(join(repo, "src"));
			const path = process.env.PATH;
			process.env.PATH = join(base, "no-programs");
			try {
				const main = { project: "plain", branch: "main", worktree: null };
				expect(await gitInfoAsync(repo)).toEqual(main);
				expect(await gitInfoAsync(join(repo, "src"))).toEqual(main);
				expect(await gitInfoAsync(wt)).toEqual({
					project: "plain",
					branch: "side",
					worktree: "wt-plain",
				});
			} finally {
				process.env.PATH = path;
			}
		}));

	test("config that can rename the push target is left to Git", () =>
		withTempDir("pulsar-git-", async (base) => {
			const remote = join(base, "remote.git");
			const repo = join(base, "renames");
			g(base, "init", "-q", "--bare", remote);
			g(base, "init", "-q", "-b", "topic", repo);
			g(repo, "commit", "-q", "--allow-empty", "-m", "init");
			g(repo, "remote", "add", "origin", remote);
			g(repo, "push", "-q", "-u", "origin", "topic");
			g(repo, "push", "-q", "origin", "topic:renamed");
			g(repo, "fetch", "-q");
			const branch = async () =>
				(await gitInfoAsync(repo, { force: true })).branch;
			expect(await branch()).toBe("topic");
			const refspec = "refs/heads/topic:refs/heads/renamed";
			g(repo, "config", "remote.origin.push", refspec);
			expect(await branch()).toBe("renamed");
			g(repo, "config", "--unset", "remote.origin.push");
			// The same setting from an included file.
			writeFileSync(
				join(base, "extra"),
				`[remote "origin"]\n\tpush = ${refspec}\n`,
			);
			g(repo, "config", "include.path", join(base, "extra"));
			expect(await branch()).toBe("renamed");
		}));
});
