import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { push } from "../src/git-actions.ts";
import { fileOf, prReview, prReviewFile, threadOf } from "../src/pr-review.ts";
import type { FakeGhState } from "./fake-gh.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { errorCodeOf as code } from "./helpers.ts";
import {
	createGitActionRig,
	setupFakeGh,
	DEFAULT_VERIFIED as VERIFIED,
} from "./http-harness.ts";

setDefaultTimeout(30_000);
const gh = setupFakeGh();
const SLUG = "acme/demo";
const HEAD = "a".repeat(40);
const [THREAD, OTHER] = ["PRRT_kwDOAbc123", "PRRT_kwDOOther9"];

async function branch(name: string) {
	const bare = tmpFolder();
	g(bare, "init", "-q", "--bare");
	const d = gitRepo();
	g(d, "remote", "add", "origin", `https://github.com/${SLUG}.git`);
	g(d, "config", "remote.origin.pushurl", bare);
	g(d, "push", "-q", "-u", "origin", "main");
	g(d, "remote", "set-head", "origin", "main");
	g(d, "switch", "-q", "-c", name);
	appendFileSync(join(d, "a.txt"), "four\n");
	g(d, "commit", "-qam", "Make it four");
	await push(d, {});
	return d;
}

const state = (
	head: string,
	extra: Partial<FakeGhState> = {},
): FakeGhState => ({
	prs: {
		[head]: {
			number: 12,
			url: `https://github.com/${SLUG}/pull/12`,
			title: "Make it four",
			state: "OPEN",
			baseRefName: "main",
			headRefName: head,
			headRefOid: HEAD,
			reviewDecision: "CHANGES_REQUESTED",
			statusCheckRollup: [
				{
					__typename: "CheckRun",
					name: "test",
					status: "COMPLETED",
					conclusion: "FAILURE",
				},
			],
		},
	},
	files: [
		{
			filename: "a.txt",
			status: "modified",
			additions: 1,
			deletions: 0,
			changes: 1,
			patch: "+four",
		},
		{
			filename: "big.json",
			status: "modified",
			additions: 9000,
			deletions: 10,
			changes: 9010,
		},
	],
	threads: [
		{
			id: THREAD,
			isResolved: false,
			isOutdated: false,
			viewerCanResolve: true,
			viewerCanUnresolve: false,
			viewerCanReply: true,
			path: "a.txt",
			line: 4,
			diffSide: "RIGHT",
			comments: {
				nodes: [
					{
						databaseId: 501,
						author: { login: "rev" },
						body: "Why four?",
						createdAt: "2026-11-20T10:00:00Z",
					},
				],
			},
		},
	],
	viewerDidAuthor: true,
	threadPrs: {
		[THREAD]: { number: 12, repo: SLUG },
		[OTHER]: { number: 99, repo: SLUG },
	},
	...extra,
});

const errMsg = (p: Promise<unknown>) =>
	p.then(
		() => "ok",
		(e: Error) => e.message,
	);
afterAll(() => cleanupRepos());

test("fileOf, threadOf, prReview & prReviewFile", async () => {
	expect(
		fileOf({
			filename: "b",
			previous_filename: "a",
			status: "renamed",
			changes: 0,
		})?.file,
	).toMatchObject({ oldPath: "a", status: "renamed" });
	expect(
		fileOf({
			filename: "h",
			status: "modified",
			changes: 1,
			patch: "x".repeat(600 * 1024),
		})?.file.tooLarge,
	).toBe(true);
	expect(threadOf({ id: "x y", path: "a" })).toBeNull();
	expect(
		threadOf({
			id: THREAD,
			path: "a",
			line: null,
			originalLine: 3,
			isOutdated: true,
			isResolved: true,
			viewerCanUnresolve: true,
			diffSide: "LEFT",
			comments: {
				nodes: [{ databaseId: 1, body: "b", url: "javascript:alert(1)" }],
			},
		}),
	).toMatchObject({
		outdated: true,
		resolved: true,
		canResolve: true,
		side: "LEFT",
		comments: [{ author: "someone", url: null }],
	});

	const d = await branch("rv-read");
	gh.set(state("rv-read"));
	expect(await prReview("a", d, true)).toMatchObject({
		agent: "a",
		pr: { number: 12, state: "open", head: "rv-read", base: "main" },
		head: HEAD,
		ownPr: true,
		review: "changes_requested",
		checks: [{ name: "test", state: "fail" }],
	});
	expect(await prReviewFile("a", d, "a.txt")).toMatchObject({
		path: "a.txt",
		tooLarge: false,
	});
	expect((await prReviewFile("a", d, "big.json")).tooLarge).toBe(true);
	expect(await code(prReviewFile("a", d, "../etc/passwd"))).toBe("not_found");

	gh.set(
		state("rv-read", {
			threads: Array.from({ length: 520 }, (_, i) => ({
				id: `PRRT_t${i}`,
				isResolved: false,
				path: "a.txt",
				line: 4,
				diffSide: "RIGHT",
				comments: {
					totalCount: i === 0 ? 120 : 1,
					nodes: [{ databaseId: i, body: `c${i}` }],
				},
			})),
			files: Array.from({ length: 301 }, (_, i) => ({
				filename: `f${i}.txt`,
				status: "added",
				additions: 1,
				deletions: 0,
				changes: 1,
				patch: "+x",
			})),
		}),
	);
	const rm = await prReview("a", d, true);
	expect([
		rm.files.length,
		rm.truncated,
		rm.threads.length,
		rm.threadsTruncated,
	]).toEqual([300, true, 500, true]);
	const before = gh.calls().length;
	await prReview("a", d);
	expect(gh.calls()).toHaveLength(before);
	gh.set({ prs: {}, mode: "logged_out" });
	expect(await prReview("a", d, true)).toMatchObject({
		pr: null,
		reason: "gh_logged_out",
	});
	expect(await prReview("a", null)).toMatchObject({ reason: "no_github" });
});

describe("service and routes", () => {
	let rig: Awaited<ReturnType<typeof createGitActionRig>>;
	beforeAll(async () => {
		rig = await createGitActionRig("pr-review", { gh });
	});
	afterAll(() => rig.close());

	test("comment, reply, resolve, review, validation & HTTP routes", async () => {
		const d = await branch("rv-write");
		gh.set(state("rv-write"));
		const a = rig.seedAgent({ cwd: d, sessionId: "rv-1", branch: "feat" });
		a.status = "busy";
		const run = (op: string, params: object) =>
			rig.service.acting.run(
				VERIFIED,
				op as "git.comment",
				{ agent: a.id },
				params,
			);
		const ok = {
			number: 12,
			head: HEAD,
			path: "a.txt",
			line: 4,
			side: "RIGHT",
			body: "@/etc/passwd",
		};

		await run("git.comment", ok);
		await run("git.reply", { number: 12, thread: THREAD, body: "Because." });
		await run("git.resolve", { number: 12, thread: THREAD, resolved: true });
		expect(
			(gh.state().threads as { isResolved: boolean }[])[0]!.isResolved,
		).toBe(true);
		await run("git.review", {
			number: 12,
			head: HEAD,
			event: "request_changes",
			body: "--approve",
		});
		expect(gh.state().submitted).toHaveLength(1);
		const ops = rig.store.db
			.prepare(
				"SELECT op FROM audit WHERE op LIKE 'git.%' AND ok = 1 AND target = ? ORDER BY id",
			)
			.all(a.id) as { op: string }[];
		expect(ops.map((o) => o.op)).toEqual([
			"git.comment",
			"git.reply",
			"git.resolve",
			"git.review",
		]);

		expect(await errMsg(run("git.comment", { ...ok, number: 13 }))).toContain(
			"PR changed",
		);
		expect(
			await errMsg(
				run("git.resolve", { number: 12, thread: OTHER, resolved: true }),
			),
		).toBe("That thread is not on this PR.");
		expect(
			await code(
				run("git.review", {
					number: 12,
					head: HEAD,
					event: "comment",
					body: "",
				}),
			),
		).toBe("bad_request");

		expect((await rig.service.prReview.review(a.id)).head).toBe(HEAD);
		const moved = state("rv-write");
		(moved.prs["rv-write"] as { headRefOid: string }).headRefOid = "d".repeat(
			40,
		);
		gh.set(moved);
		expect((await rig.service.prReview.review(a.id)).head).toBe(HEAD);
		expect(await errMsg(run("git.comment", ok))).toContain("new commits");

		gh.set({
			...state("rv-write"),
			writeError: "GraphQL: Can not approve your own pull request",
		});
		expect(
			await errMsg(
				run("git.review", {
					number: 12,
					head: HEAD,
					event: "approve",
					body: "",
				}),
			),
		).toContain("Can not approve");

		gh.set(state("rv-write"));
		const id = encodeURIComponent(a.id);
		expect([
			(await rig.api(`/agents/${id}/git/review`)).status,
			(await rig.api(`/agents/${id}/git/review/file?path=a.txt`)).status,
			(await rig.api(`/agents/${id}/git/review/file?path=nope`)).status,
			(
				await rig.post(`/agents/${id}/git/review`, {
					number: 12,
					head: HEAD,
					event: "comment",
					body: "x",
				})
			).status,
			(await rig.post(`/agents/${id}/git/comment`, { number: 12 })).status,
		]).toEqual([200, 200, 404, 401, 400]);
		expect(
			(await rig.json<{ features: string[] }>("/hello")).body.features,
		).toContain("prreview");
	});
});
