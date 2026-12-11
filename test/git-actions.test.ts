import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	cpSync,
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

const PATH = process.env.PATH ?? "";
const gh = setupFakeGh();
const SLUG = "acme/demo";
let template: { d: string; bare: string } | undefined;

function project() {
	template ??= (() => {
		const bare = tmpFolder();
		g(bare, "init", "-q", "--bare");
		const d = gitRepo();
		g(d, "remote", "add", "origin", `https://github.com/${SLUG}.git`);
		g(d, "config", "remote.origin.pushurl", bare);
		g(d, "push", "-q", "-u", "origin", "main");
		g(d, "remote", "set-head", "origin", "main");
		return { d, bare };
	})();
	const bare = tmpFolder();
	const d = tmpFolder();
	cpSync(template.bare, bare, { recursive: true });
	cpSync(template.d, d, { recursive: true });
	g(d, "config", "remote.origin.pushurl", bare);
	return { d, bare };
}
async function message(p: Promise<unknown>) {
	try {
		await p;
		return "ok";
	} catch (e) {
		return (e as Error).message;
	}
}
const lines = (s: string) => s.trim().split("\n").filter(Boolean);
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
		expect((await gitStatus("a", null)).reason).toBe("no_cwd");
		expect((await gitStatus("a", tmpFolder())).reason).toBe("not_a_repo");
		expect(await gitStatus("a", gitRepo())).toMatchObject({
			remote: null,
			github: false,
		});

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
		expect(await message(commit(d, { files: ["a.txt"], message: "m" }))).toBe(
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
		const r = await commit(d, {
			files: ["a.txt", "new.txt", "gone.txt", "new name.txt"],
			message: "Fix\n\nBody.",
		});
		expect(r).toMatchObject({ branch: "feat", subject: "Fix", files: 4 });
		expect(
			lines(g(d, "show", "--name-status", "--format=", "-M", "HEAD")).sort(),
		).toEqual(
			[
				"M\ta.txt",
				"A\tnew.txt",
				"D\tgone.txt",
				"R100\told name.txt\tnew name.txt",
			].sort(),
		);
		expect(lines(g(d, "diff", "--cached", "--name-only"))).toEqual([
			"agent.txt",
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
		expect(await code(commit(d2, { files: ["a.txt"], message: "m" }))).toBe(
			"confirm_default",
		);
		expect(
			await code(
				commit(d2, { files: ["../x"], message: "m", confirmDefault: true }),
			),
		).toBe("not_found");
		expect(
			await code(
				commit(d2, { files: ["a.txt"], message: "m", newBranch: "bad..name" }),
			),
		).toBe("git_refused");
		expect(
			(await commit(d2, { files: ["a.txt"], message: "m", newBranch: "fix/1" }))
				.branch,
		).toBe("fix/1");

		const hook = join(d2, ".git/hooks/pre-commit");
		writeFileSync(hook, "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(d2, "new.txt"), "n\n");
		expect(
			await message(commit(d2, { files: ["new.txt"], message: "m" })),
		).toBe("lint failed");
		expect(g(d2, "diff", "--cached", "--name-only")).toBe("");
		expect(
			await code(
				commit(d2, { files: ["new.txt"], message: "m", newBranch: "try/1" }),
			),
		).toBe("git_failed");
		expect(g(d2, "branch", "--list", "try/1")).toBe("");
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
		expect(await message(push(d, {}))).toContain("behind upstream");
		writeFileSync(join(d, "x.txt"), "x\n");
		g(d, "add", "x.txt");
		g(d, "commit", "-qm", "other");
		expect(await message(push(d, {}))).toContain("diverged");

		g(d, "checkout", "-q", "-b", "feature", "origin/main");
		appendFileSync(join(d, "a.txt"), "four\n");
		g(d, "commit", "-qam", "on feature");
		expect(await message(createPr(d, {}))).toBe("Push the branch first.");
		expect((await push(d, {})).upstream).toBe("origin/feature");
		expect(g(bare, "log", "-1", "--format=%s", "feature").trim()).toBe(
			"on feature",
		);

		g(bare, "branch", "-q", "-D", "feature");
		g(d, "update-ref", "-d", "refs/remotes/origin/feature");
		expect((await gitStatus("a", d, { pr: false })).upstreamGone).toBe(true);
		expect((await push(d, {})).pushed).toBe(true);

		g(d, "switch", "-q", "main");
		appendFileSync(join(d, "a.txt"), "m\n");
		g(d, "commit", "-qam", "on main");
		expect(await code(push(d, {}))).toBe("confirm_default");
		expect((await push(d, { confirmDefault: true })).pushed).toBe(true);

		const hook = join(bare, "hooks/pre-receive");
		writeFileSync(hook, "#!/bin/sh\necho 'protected' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		g(d, "switch", "-q", "-c", "blocked");
		appendFileSync(join(d, "a.txt"), "b\n");
		g(d, "commit", "-qam", "b");
		expect(await message(push(d, {}))).toContain("protected");

		expect(
			pushError(
				"",
				"git@github.com: Permission denied.\nfatal: Could not read.\n",
				"fatal",
			),
		).toBe("git@github.com: Permission denied.");
		expect(
			pushError(
				"To /r\n!\tHEAD:refs/heads/feat\t[rejected] (non-fast-forward)\n",
				"error\n",
				"error",
			),
		).toBe("Push rejected (non-fast-forward)");
	});

	test("PR creation, draft/title/errors, gh missing/logged out & PR details", async () => {
		const d = project().d;
		g(d, "switch", "-q", "-c", "feat");
		appendFileSync(join(d, "a.txt"), "four\n");
		g(d, "commit", "-qam", "c1");
		await push(d, {});
		gh.set({ prs: {}, next: 7 });
		const created = await createPr(d, {});
		expect(created).toMatchObject({
			created: true,
			pr: { number: 7, state: "open", base: "main", head: "feat" },
		});
		expect((await createPr(d, {})).created).toBe(false);

		const root = (await gitStatus("a", d, { pr: false })).root!;
		gh.set({ prs: {}, next: 12 });
		forgetPr(root);
		expect(
			(await createPr(d, { title: "T", body: "B", draft: true })).pr,
		).toMatchObject({ number: 12, title: "T", state: "draft" });

		gh.set({ prs: {}, mode: "logged_out" });
		forgetPr(root);
		expect(await message(createPr(d, {}))).toContain("not logged in");

		const gitOnly = tmpFolder();
		symlinkSync(Bun.which("git")!, join(gitOnly, "git"));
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
						{
							__typename: "StatusContext",
							context: "deploy",
							state: "SUCCESS",
							targetUrl: "https://deploy",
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
			comments: [
				{
					user: { login: "rev" },
					body: "Off by one",
					path: "a.txt",
					line: 4,
					html_url: "https://github.com/acme/demo/pull/3#r1",
					created_at: "2026-11-19T10:01:00Z",
				},
			],
		});
		const r = await prDetails("a", d);
		expect(r).toMatchObject({
			pr: { number: 3 },
			review: "changes_requested",
			checks: [
				{ name: "test", state: "fail", workflow: "CI" },
				{ name: "deploy", state: "pass" },
			],
		});
		expect(r.comments).toHaveLength(2);
		expect(checkOf({ status: "COMPLETED", conclusion: "SKIPPED" }).state).toBe(
			"skipped",
		);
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
		const a = rig.seedAgent({ cwd: d, sessionId: "git-svc-1", branch: "feat" });
		a.status = "busy";
		const run = (op: "git.commit" | "git.push" | "git.pr", params: object) =>
			service.acting.run(VERIFIED, op, { agent: a.id }, params);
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
		expect(await run("git.push", {})).toMatchObject({ pushed: true });
		expect(await run("git.pr", {})).toMatchObject({ pr: { number: 21 } });
		expect(await code(run("git.push", { force: true }))).toBe("bad_request");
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
		expect(
			await (await rig.api(`/agents/${id}/git/status`)).json(),
		).toMatchObject({ agent: a.id, branch: "feat", dirty: 0 });
		expect(
			(
				await rig.post(`/agents/${id}/git/commit`, {
					files: ["a.txt"],
					message: "m",
				})
			).status,
		).toBe(401);
		expect(
			(await rig.post(`/agents/${id}/git/push`, { force: true })).status,
		).toBe(400);
		expect((await rig.api("/agents/nope/git/status")).status).toBe(404);
		expect(
			(await rig.json<{ features: string[] }>("/hello")).body.features,
		).toContain("git");
	});
});
