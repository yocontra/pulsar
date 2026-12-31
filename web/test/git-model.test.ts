import { describe, expect, test } from "bun:test";
import type { ChangedFile, GitStatus } from "../src/api/types.ts";
import {
	blocked,
	branchFrom,
	commitReason,
	draftMessage,
	fixRequest,
	gitRemoteText,
	prReason,
	pushReason,
	quickAction,
} from "../src/features/git/model.ts";

const base: GitStatus = {
	agent: "a",
	available: true,
	root: "/w",
	branch: "feat",
	head: "abc1234",
	defaultBranch: "main",
	onDefault: false,
	remote: "origin",
	upstream: "origin/feat",
	pushTo: "origin/feat",
	upstreamGone: false,
	ahead: 0,
	behind: 0,
	dirty: 0,
	conflicted: 0,
	operation: null,
	github: true,
	gh: "ok",
	pr: null,
};
const st = (over: Partial<GitStatus>): GitStatus => ({ ...base, ...over });
const PR = {
	number: 7,
	url: "https://github.com/a/b/pull/7",
	title: "T",
	state: "open" as const,
	base: "main",
	head: "feat",
};
const file = (path: string, status: ChangedFile["status"], oldPath?: string) =>
	({
		path,
		status,
		...(oldPath ? { oldPath } : {}),
		staged: false,
		unstaged: true,
		binary: false,
		added: 1,
		removed: 0,
		key: path,
	}) satisfies ChangedFile;

describe("git model", () => {
	test("a detached HEAD shows the remote, not a missing push target", () => {
		expect(
			gitRemoteText(st({ branch: null, upstream: null, pushTo: null })),
		).toBe("origin");
		expect(gitRemoteText(st({ upstream: null }))).toBe(
			"Not pushed to origin/feat yet",
		);
	});

	test("quickAction covers dirty, clean, PR, and disabled states", () => {
		const q = (over: Partial<GitStatus>) => quickAction(st(over), "studio");
		expect(q({ dirty: 2 })).toEqual({
			label: "Commit, push & PR",
			steps: ["commit", "push", "pr"],
		});
		for (const over of [
			{ dirty: 2, pr: PR },
			{ dirty: 1, branch: "main", onDefault: true },
			{ dirty: 1, github: false },
			{ dirty: 1, gh: "missing" },
		] as Partial<GitStatus>[])
			expect(q(over).label).toBe("Commit & push");
		expect(q({ dirty: 1, remote: null }).label).toBe("Commit");
		expect(q({ dirty: 1, behind: 1 }).label).toBe("Commit");
		expect(q({ dirty: 1, branch: null }).steps).toEqual(["commit"]);

		expect(q({ ahead: 2 }).steps).toEqual(["push", "pr"]);
		expect(q({ upstream: null }).label).toBe("Push & create PR");
		expect(q({ ahead: 2, pr: PR }).label).toBe("Push");
		expect(q({}).label).toBe("Create PR");
		expect(q({ pr: PR })).toEqual({
			label: "View PR #7",
			steps: [],
			href: PR.url,
		});
		expect(q({ pr: { ...PR, state: "merged" } }).label).toBe("Create PR");

		expect(q({ behind: 2 }).disabled).toContain("outdated branch");
		expect(q({ behind: 2, ahead: 1 }).disabled).toContain("diverged");
		expect(q({ github: false }).disabled).toContain(
			"Make changes before committing",
		);
		expect(q({ branch: null, github: false }).disabled).toContain(
			"Detached HEAD",
		);
		expect(q({ operation: "rebase", dirty: 3 }).disabled).toContain(
			"current rebase",
		);
		expect(q({ conflicted: 1, dirty: 1 }).disabled).toContain(
			"merge conflicts",
		);
		expect(quickAction(undefined, "x").disabled).toBe("Reading the worktree…");
		expect(
			quickAction(st({ available: false, reason: "unsupported" }), "x")
				.disabled,
		).toContain("older Pulsar");
	});

	test("commitReason, pushReason, prReason, blocked, and drafts", () => {
		expect(commitReason(st({}))).toContain("Make changes before committing");
		expect(commitReason(st({ dirty: 1 }))).toBeNull();
		expect(pushReason(st({}))).toBe("Nothing to push.");
		expect(pushReason(st({ remote: null, ahead: 1 }))).toContain("no remote");
		expect(pushReason(st({ branch: null }))).toContain("Detached HEAD");
		expect(pushReason(st({ upstream: null }))).toBeNull();
		expect(prReason(st({ ahead: 1 }), "studio")).toBe("Push the branch first.");
		expect(prReason(st({ gh: "logged_out" }), "studio")).toContain(
			"gh auth login",
		);
		expect(prReason(st({ gh: "missing" }), undefined)).toContain(
			"gh isn't installed",
		);
		expect(prReason(st({ onDefault: true, branch: "main" }), "s")).toContain(
			"default branch",
		);
		expect(prReason(st({ github: false }), "s")).toBe(
			"PRs need a GitHub remote.",
		);
		expect(blocked(st({}))).toBeNull();

		expect(draftMessage([])).toBe("");
		expect(draftMessage([file("src/a.ts", "modified")])).toBe(
			"Update src/a.ts",
		);
		expect(draftMessage([file("b.ts", "untracked")])).toBe("Add b.ts");
		expect(draftMessage([file("src/new.ts", "renamed", "src/old.ts")])).toBe(
			"Rename old.ts to new.ts",
		);
		expect(
			draftMessage([
				file("src/auth/a.ts", "modified"),
				file("src/auth/b.ts", "added"),
				file("src/auth/c/d.ts", "deleted"),
			]),
		).toBe(
			"Update src/auth: a.ts, b.ts and 1 more\n\n- src/auth/a.ts\n- src/auth/b.ts (added)\n- src/auth/c/d.ts (deleted)",
		);
		expect(branchFrom("Fix the token race!\n\nbody", "pi")).toBe(
			"pulsar/fix-the-token-race",
		);
		expect(branchFrom("", "Codex Agent")).toBe("pulsar/codex-agent");

		const text = fixRequest({
			pr: { number: 3, url: "https://x/pull/3" },
			checks: [
				{ name: "test", state: "fail", url: "https://ci/1" },
				{ name: "lint", state: "pass", url: null },
			],
			comments: [
				{ author: "rev", body: "Off\nby one", path: "a.ts", line: 4 },
				{ author: "bot", body: "x".repeat(2000), path: null, line: null },
			],
		});
		expect(text.split("\n").slice(0, 7)).toEqual([
			"Please fix PR #3 (https://x/pull/3).",
			"",
			"Failing checks:",
			"- test (https://ci/1)",
			"",
			"Review comments:",
			"- rev on a.ts:4: Off by one",
		]);
		expect(text).not.toContain("lint");
		expect(text.length).toBeLessThan(1000);
		expect(fixRequest({ pr: null, checks: [], comments: [] })).toBe("");
	});
});
