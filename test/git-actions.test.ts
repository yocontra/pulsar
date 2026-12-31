import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import {
	checkOf,
	commit,
	createPr,
	forgetPr,
	gitStatus,
	mergeBranchOrPr,
	parsePorcelain,
	prDetails,
	push,
	pushError,
} from "../src/git-actions.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { errorCodeOf as code } from "./helpers.ts";
import {
	createGitActionRig,
	setupFakeGh,
	DEFAULT_VERIFIED as VERIFIED,
} from "./http-harness.ts";

const PATH = process.env.PATH ?? "",
	gh = setupFakeGh(),
	SLUG = "acme/demo";
let template: { d: string; bare: string } | undefined;

function project() {
	template ??= (() => {
		const bare = tmpFolder(),
			d = gitRepo();
		g(bare, "init", "-q", "--bare");
		g(d, "remote", "add", "origin", `https://github.com/${SLUG}.git`);
		g(d, "config", "remote.origin.pushurl", bare);
		g(d, "push", "-q", "-u", "origin", "main");
		g(d, "remote", "set-head", "origin", "main");
		return { d, bare };
	})();
	const bare = tmpFolder(),
		d = tmpFolder();
	cpSync(template.bare, bare, { recursive: true });
	cpSync(template.d, d, { recursive: true });
	g(d, "config", "remote.origin.pushurl", bare);
	return { d, bare };
}
const errMsg = async (p: Promise<unknown>) => {
		try {
			await p;
			return "ok";
		} catch (e) {
			return (e as Error).message;
		}
	},
	lines = (s: string) => s.trim().split("\n").filter(Boolean);
afterAll(() => cleanupRepos());

describe("status & commit", () => {
	test("parses porcelain v2, clean/dirty/merge/detached/no-cwd/not-a-repo/no-remote", async () => {
		expect(
			parsePorcelain(
				[
					"# branch.oid 0123456789abcdef",
					"# branch.head feat",
					"# branch.upstream origin/feat",
					"# branch.ab +2 -1",
					"1 .M N... 100644 100644 100644 a a a.txt",
					"2 R. N... 100644 100644 100644 a a R100 new.txt",
					"old.txt",
					"u UU N... 1 2 3 4 a b c c.txt",
					"? x.txt",
					"",
				].join("\0"),
			),
		).toEqual({
			ab: true,
			branch: "feat",
			head: "0123456",
			upstream: "origin/feat",
			ahead: 2,
			behind: 1,
			dirty: 4,
			conflicted: 1,
		});

		const { d } = project();
		expect(await gitStatus("a", d)).toMatchObject({
			available: true,
			branch: "main",
			defaultBranch: "main",
			onDefault: true,
			remote: "origin",
			ahead: 0,
			dirty: 0,
			github: true,
			pr: null,
		});
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		writeFileSync(join(d, "new.txt"), "n\n");
		expect(await gitStatus("a", d)).toMatchObject({
			branch: "feat",
			onDefault: false,
			upstream: null,
			dirty: 2,
			gh: "ok",
		});
		expect([
			(await gitStatus("a", null)).reason,
			(await gitStatus("a", tmpFolder())).reason,
		]).toEqual(["no_cwd", "not_a_repo"]);

		g(d, "switch", "-q", "main");
		writeFileSync(join(d, "a.txt"), "ours\n");
		g(d, "commit", "-qam", "ours");
		g(d, "switch", "-q", "-c", "other");
		g(d, "reset", "-q", "--hard", "HEAD~1");
		writeFileSync(join(d, "a.txt"), "theirs\n");
		g(d, "commit", "-qam", "theirs");
		try {
			g(d, "merge", "-q", "main");
		} catch {}
		expect(await gitStatus("a", d)).toMatchObject({
			operation: "merge",
			conflicted: 1,
		});
		expect(await errMsg(commit(d, { files: ["a.txt"], message: "m" }))).toBe(
			"A merge is in progress. Finish or abort it in the terminal first.",
		);
		g(d, "merge", "--abort");
		g(d, "switch", "-q", "--detach", "HEAD");
		expect((await gitStatus("a", d)).branch).toBeNull();
	});

	test("commits chosen/partly-staged files, handles newBranch, guards & failing hooks", async () => {
		const { d } = project();
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		writeFileSync(join(d, "new.txt"), "n\n");
		rmSync(join(d, "gone.txt"));
		g(d, "mv", "old name.txt", "new name.txt");
		writeFileSync(join(d, "agent.txt"), "wip\n");
		g(d, "add", "agent.txt");
		expect(
			await commit(d, {
				files: ["a.txt", "new.txt", "gone.txt", "new name.txt"],
				message: "Fix\n\nBody.",
			}),
		).toMatchObject({ branch: "feat", subject: "Fix", files: 4 });
		expect([
			lines(g(d, "show", "--name-status", "--format=", "-M", "HEAD")).sort(),
			lines(g(d, "diff", "--cached", "--name-only")),
		]).toEqual([
			[
				"A\tnew.txt",
				"D\tgone.txt",
				"M\ta.txt",
				"R100\told name.txt\tnew name.txt",
			],
			["agent.txt"],
		]);

		appendFileSync(join(d, "a.txt"), "staged\n");
		g(d, "add", "a.txt");
		appendFileSync(join(d, "a.txt"), "unstaged\n");
		await commit(d, { files: ["a.txt"], message: "both" });
		expect(g(d, "show", "HEAD:a.txt")).toContain("staged\nunstaged\n");

		const d2 = project().d;
		expect(await code(commit(d2, { files: ["a.txt"], message: "m" }))).toBe(
			"git_refused",
		);
		appendFileSync(join(d2, "a.txt"), "x\n");
		expect([
			await code(commit(d2, { files: ["a.txt"], message: "m" })),
			await code(
				commit(d2, { files: ["../x"], message: "m", confirmDefault: true }),
			),
			await code(
				commit(d2, { files: ["a.txt"], message: "m", newBranch: "bad..name" }),
			),
			(await commit(d2, { files: ["a.txt"], message: "m", newBranch: "fix/1" }))
				.branch,
		]).toEqual(["confirm_default", "not_found", "git_refused", "fix/1"]);

		const hook = join(d2, ".git/hooks/pre-commit");
		writeFileSync(hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(d2, "new.txt"), "n\n");
		expect(await errMsg(commit(d2, { files: ["new.txt"], message: "m" }))).toBe(
			"lint failed",
		);
		expect(g(d2, "diff", "--cached", "--name-only")).toBe("");
		expect(
			await code(
				commit(d2, { files: ["new.txt"], message: "m", newBranch: "try/1" }),
			),
		).toBe("git_failed");
		expect(g(d2, "branch", "--list", "try/1")).toBe("");
	});

	test("commits a deletion that is already staged", async () => {
		const d = project().d;
		g(d, "switch", "-q", "-c", "feat");
		writeFileSync(join(d, "gone.txt"), "x\n");
		g(d, "add", "gone.txt");
		g(d, "commit", "-qm", "add");
		g(d, "rm", "-q", "gone.txt");
		appendFileSync(join(d, "a.txt"), "more\n");
		await commit(d, { files: ["gone.txt", "a.txt"], message: "both" });
		expect(lines(g(d, "show", "--name-status", "--format=", "HEAD"))).toEqual([
			"M\ta.txt",
			"D\tgone.txt",
		]);
		g(d, "rm", "-q", "a.txt");
		await commit(d, { files: ["a.txt"], message: "only" });
		expect(g(d, "status", "--porcelain")).toBe("");
	});
});

describe("push & PR", () => {
	test("push sets upstream, handles behind/diverged/default/gone/hook errors & formats pushError", async () => {
		const { d, bare } = project();
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		g(d, "commit", "-qam", "c1");
		expect(await push(d, {})).toEqual({
			branch: "feat",
			remote: "origin",
			upstream: "origin/feat",
			pushed: true,
		});
		expect((await push(d, {})).pushed).toBe(false);
		g(d, "reset", "-q", "--hard", "HEAD~1");
		expect(await errMsg(push(d, {}))).toContain("behind upstream");
		writeFileSync(join(d, "x.txt"), "x\n");
		g(d, "add", "x.txt");
		g(d, "commit", "-qm", "other");
		expect(await errMsg(push(d, {}))).toContain("diverged");

		g(d, "switch", "-q", "-c", "feature", "origin/main");
		appendFileSync(join(d, "a.txt"), "four\n");
		g(d, "commit", "-qam", "on feature");
		expect(await errMsg(createPr(d, {}))).toBe("Push the branch first.");
		expect((await push(d, {})).upstream).toBe("origin/feature");
		g(bare, "branch", "-q", "-D", "feature");
		g(d, "update-ref", "-d", "refs/remotes/origin/feature");
		expect([
			(await gitStatus("a", d, { pr: false })).upstreamGone,
			(await push(d, {})).pushed,
		]).toEqual([true, true]);

		g(d, "switch", "-q", "main");
		appendFileSync(join(d, "a.txt"), "m\n");
		g(d, "commit", "-qam", "on main");
		expect([
			await code(push(d, {})),
			(await push(d, { confirmDefault: true })).pushed,
		]).toEqual(["confirm_default", true]);

		const hook = join(bare, "hooks/pre-receive");
		writeFileSync(hook, "#!/bin/sh\necho 'protected' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		g(d, "switch", "-q", "-c", "blocked");
		appendFileSync(join(d, "a.txt"), "b\n");
		g(d, "commit", "-qam", "b");
		expect([
			(await errMsg(push(d, {}))).includes("protected"),
			pushError(
				"To /r\n!\tHEAD:refs/heads/feat\t[rejected] (non-fast-forward)\n",
				"error\n",
				"error",
			),
		]).toEqual([true, "Push rejected (non-fast-forward)"]);
	});

	test("PR creation, draft/title/errors, gh missing/logged out & PR details", async () => {
		const d = project().d;
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		g(d, "commit", "-qam", "c1");
		await push(d, {});
		gh.set({ prs: {}, next: 7 });
		expect(
			await createPr(d, { title: "T", body: "B", draft: true }),
		).toMatchObject({
			created: true,
			pr: {
				number: 7,
				title: "T",
				state: "draft",
				base: "main",
				head: "feat",
			},
		});
		expect((await createPr(d, {})).created).toBe(false);

		const root = (await gitStatus("a", d, { pr: false })).root!;
		gh.set({ prs: {}, mode: "logged_out" });
		forgetPr(root);
		expect(await errMsg(createPr(d, {}))).toContain("not logged in");

		const gitOnly = tmpFolder();
		const git = Bun.which("git")!;
		if (process.platform === "win32") {
			// Git for Windows resolves its installation relative to its executable.
			writeFileSync(join(gitOnly, "git.cmd"), `@"${git}" %*\r\n`);
		} else {
			symlinkSync(git, join(gitOnly, "git"));
		}
		process.env.PATH = gitOnly;
		try {
			forgetPr(root);
			expect((await gitStatus("a", d)).gh).toBe("missing");
		} finally {
			process.env.PATH = `${gh.dir}${delimiter}${PATH}`;
			forgetPr(root);
		}

		gh.set({
			prs: {
				feat: {
					number: 3,
					url: `https://github.com/${SLUG}/pull/3`,
					title: "Four",
					state: "OPEN",
					isDraft: false,
					baseRefName: "main",
					headRefName: "feat",
					reviewDecision: "CHANGES_REQUESTED",
					statusCheckRollup: [
						{
							__typename: "CheckRun",
							name: "test",
							status: "COMPLETED",
							conclusion: "FAILURE",
							detailsUrl: "https://ci/1",
							workflowName: "CI",
						},
					],
					reviews: [
						{
							author: { login: "rev" },
							body: "Empty case",
							state: "CHANGES_REQUESTED",
							submittedAt: "2026-11-19T10:00:00Z",
						},
					],
				},
			},
		});
		const r = await prDetails("a", d);
		expect([
			r.pr?.number,
			r.review,
			r.checks[0]?.state,
			r.comments.length,
			checkOf({ status: "COMPLETED", conclusion: "SKIPPED" }).state,
		]).toEqual([3, "changes_requested", "fail", 1, "skipped"]);
	});

	test("PR details keep the newest inline comments, oldest first, and name a missing GitHub remote", async () => {
		const d = project().d;
		g(d, "switch", "-q", "-c", "feat");
		gh.set({
			prs: {
				feat: {
					number: 3,
					url: `https://github.com/${SLUG}/pull/3`,
					title: "Fix",
					state: "OPEN",
					isDraft: false,
					baseRefName: "main",
					headRefName: "feat",
				},
			},
			comments: Array.from({ length: 130 }, (_, i) => ({
				user: { login: "rev" },
				body: `c${i + 1}`,
				path: "a.txt",
				line: 1,
			})),
		});
		const bodies = (await prDetails("a", d)).comments.map((c) => c.body);
		expect([bodies.length, bodies[0], bodies.at(-1)]).toEqual([
			50,
			"c81",
			"c130",
		]);

		const local = gitRepo();
		g(local, "switch", "-q", "-c", "feat");
		expect((await prDetails("a", local)).reason).toBe("no_github");
		g(local, "switch", "-q", "--detach");
		expect((await prDetails("a", local)).reason).toBeUndefined();
	});
});

describe("merge", () => {
	test("refuses when the PR lookup fails & restores the branch when the squash commit fails", async () => {
		const d = project().d;
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		g(d, "commit", "-qam", "c1");
		const main = g(d, "rev-parse", "main"),
			broken = tmpFolder();
		writeFileSync(
			join(broken, "gh"),
			'#!/usr/bin/env bun\nconsole.error("HTTP 502: Bad Gateway");\nprocess.exit(1);\n',
		);
		chmodSync(join(broken, "gh"), 0o755);
		process.env.PATH = `${broken}${delimiter}${PATH}`;
		try {
			expect(await code(mergeBranchOrPr(d, { deleteBranch: true }))).toBe(
				"git_refused",
			);
		} finally {
			process.env.PATH = `${gh.dir}${delimiter}${PATH}`;
			forgetPr((await gitStatus("a", d, { pr: false })).root!);
		}
		expect([
			g(d, "branch", "--show-current").trim(),
			g(d, "rev-parse", "main"),
		]).toEqual(["feat", main]);

		const d2 = gitRepo();
		g(d2, "switch", "-q", "-c", "feat");
		appendFileSync(join(d2, "a.txt"), "four\n");
		g(d2, "commit", "-qam", "c1");
		const hook = join(d2, ".git/hooks/pre-commit");
		writeFileSync(hook, "#!/bin/sh\necho lint failed >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		expect(await errMsg(mergeBranchOrPr(d2, {}))).toContain("lint failed");
		expect([
			g(d2, "branch", "--show-current").trim(),
			g(d2, "status", "--porcelain"),
		]).toEqual(["feat", ""]);
	});

	test("a local merge from a linked worktree leaves the main checkout on its own branch", async () => {
		const d = gitRepo(),
			wt = join(tmpFolder(), "wt");
		g(d, "worktree", "add", "-q", "-b", "feat", wt, "main");
		appendFileSync(join(wt, "a.txt"), "theirs\n");
		g(wt, "commit", "-qam", "c1");
		appendFileSync(join(d, "a.txt"), "ours\n");
		g(d, "commit", "-qam", "conflict");
		g(d, "switch", "-q", "-c", "userwork");
		expect(await code(mergeBranchOrPr(wt, {}))).toBe("git_failed");
		expect(g(d, "branch", "--show-current").trim()).toBe("userwork");

		g(wt, "reset", "-q", "--hard", "main");
		writeFileSync(join(wt, "b.txt"), "b\n");
		g(wt, "add", "b.txt");
		g(wt, "commit", "-qm", "c2");
		const head = g(d, "rev-parse", "HEAD");
		g(d, "switch", "-q", "--detach");
		await mergeBranchOrPr(wt, {});
		expect([
			g(d, "branch", "--show-current").trim(),
			g(d, "rev-parse", "HEAD"),
			g(d, "show", "main:b.txt"),
		]).toEqual(["", head, "b\n"]);
	});

	test("a failed cleanup is part of the result, and a retry does not merge the PR again", async () => {
		const d = project().d,
			wt = join(tmpFolder(), "wt"),
			fake = tmpFolder(),
			state = join(fake, "state");
		g(d, "worktree", "add", "-q", "-b", "feat", wt, "main");
		appendFileSync(join(wt, "a.txt"), "four\n");
		g(wt, "commit", "-qam", "c1");
		const head = g(wt, "rev-parse", "HEAD").trim();
		writeFileSync(state, "OPEN");
		writeFileSync(
			join(fake, "gh"),
			`#!/usr/bin/env bun
const fs = require("node:fs");
const state = ${JSON.stringify(state)};
if (process.argv[3] === "merge") fs.writeFileSync(state, "MERGED");
else console.log(JSON.stringify({ number: 5, url: "https://github.com/${SLUG}/pull/5", title: "t", state: fs.readFileSync(state, "utf8"), isDraft: false, baseRefName: "main", headRefName: "feat", headRefOid: "${head}" }));
`,
		);
		chmodSync(join(fake, "gh"), 0o755);
		process.env.PATH = `${fake}${delimiter}${PATH}`;
		const main = g(d, "rev-parse", "main");
		const merge = () =>
			mergeBranchOrPr(wt, { deleteBranch: true, removeWorktree: true });
		try {
			g(d, "worktree", "lock", wt);
			const partial = await merge();
			expect(partial).toMatchObject({
				via: "gh",
				worktreeRemoved: false,
				branchDeleted: false,
				message: "Merged PR #5 (squash) · could not remove the worktree",
			});
			expect(partial.problem).toBe(
				"The worktree is still there, and so is feat: cannot remove a locked working tree",
			);
			expect(existsSync(wt)).toBe(true);
			g(d, "worktree", "unlock", wt);

			expect(await merge()).toMatchObject({
				via: "gh",
				prNumber: 5,
				worktreeRemoved: true,
				branchDeleted: true,
			});
		} finally {
			process.env.PATH = `${gh.dir}${delimiter}${PATH}`;
		}
		expect(g(d, "rev-parse", "main")).toBe(main);

		// Commits made after the PR was merged are not in it: merge them, do not drop them.
		g(d, "worktree", "add", "-q", "-b", "feat", wt, head);
		appendFileSync(join(wt, "a.txt"), "five\n");
		g(wt, "commit", "-qam", "c2");
		process.env.PATH = `${fake}${delimiter}${PATH}`;
		try {
			expect(await merge()).toMatchObject({ via: "local" });
		} finally {
			process.env.PATH = `${gh.dir}${delimiter}${PATH}`;
		}
		expect(g(d, "show", "main:a.txt")).toContain("five");
	});
});

describe("service and routes", () => {
	let rig: Awaited<ReturnType<typeof createGitActionRig>>;
	beforeAll(async () => {
		rig = await createGitActionRig("git-actions", { gh });
	});
	afterAll(() => rig.close());

	test("acting ops, busy confirmation, audit, read routes & Prove Human writes", async () => {
		const { service, store } = rig;
		gh.set({ prs: {}, next: 21 });
		const { d } = project();
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		const a = rig.seedAgent({ cwd: d, sessionId: "git-svc-1", branch: "feat" }),
			run = (op: "git.commit" | "git.push" | "git.pr", params: object) =>
				service.acting.run(VERIFIED, op, { agent: a.id }, params);
		a.status = "busy";
		expect(
			await code(run("git.commit", { files: ["a.txt"], message: "m" })),
		).toBe("confirm_busy");
		expect(
			await run("git.commit", {
				files: ["a.txt"],
				message: "m",
				confirmBusy: true,
			}),
		).toMatchObject({ branch: "feat" });
		a.status = "idle";
		expect([await run("git.push", {}), await run("git.pr", {})]).toMatchObject([
			{ pushed: true },
			{ pr: { number: 21 } },
		]);
		expect(
			(
				store.db
					.prepare(
						"SELECT op FROM audit WHERE op LIKE 'git.%' AND target = ? AND ok = 1 ORDER BY id",
					)
					.all(a.id) as { op: string }[]
			).map((o) => o.op),
		).toEqual(["git.commit", "git.push", "git.pr"]);

		const id = encodeURIComponent(a.id);
		expect([
			await (await rig.api(`/agents/${id}/git/status`)).json(),
			(
				await rig.post(`/agents/${id}/git/commit`, {
					files: ["a.txt"],
					message: "m",
				})
			).status,
			(await rig.post(`/agents/${id}/git/push`, { force: true })).status,
			(await rig.api("/agents/nope/git/status")).status,
			(await rig.json<{ features: string[] }>("/hello")).body.features.includes(
				"git",
			),
		]).toMatchObject([
			{ agent: a.id, branch: "feat", dirty: 0 },
			401,
			400,
			404,
			true,
		]);
	});
});
