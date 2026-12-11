import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import { changesSummary, commitChanges } from "./changes.ts";
import type { MockAgent } from "./data.ts";
import { act, agentOr404, badRequest, err, jsonBody } from "./http.ts";
import { mockIntegrationsState } from "./observatory.ts";
import { prReview, prReviewAct, prReviewFile } from "./prreview.ts";

export class GitMockError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
interface MockGit {
	branch: string | null;
	upstream: string | null;
	ahead: number;
	behind: number;
	remote: string | null;
	github: boolean;
	gh: "ok" | "missing" | "logged_out";
	pr: W.GitPr | null;
	checks: W.GitCheck[];
	review: W.GitPrDetails["review"];
	comments: W.GitReviewComment[];
	fail?: { op: string; code: string; message: string };
	commits: number;
}
const DEFAULT = "main";
const FIRST_PR = 1500;
let nextPr = FIRST_PR;
const state = new Map<string, MockGit>();

const prOf = (a: MockAgent, n: string, branch: string): W.GitPr => ({
	number: Number(n),
	url: `${a.repoUrl ?? "https://github.com/acme/app"}/pull/${n}`,
	title:
		a.name === "apparish-auth"
			? "Fix the token refresh race"
			: `Work on ${branch}`,
	state: "open",
	base: DEFAULT,
	head: branch,
});

function gitOf(a: MockAgent): MockGit {
	let g = state.get(a.id);
	if (g) return g;
	const branch = a.branch;
	g = {
		branch,
		upstream: branch ? `origin/${branch}` : null,
		ahead: 0,
		behind: 0,
		remote: "origin",
		github: true,
		gh: "ok",
		pr: null,
		checks: [],
		review: null,
		comments: [],
		commits: 0,
	};
	if (a.name === "apparish-auth" && branch) {
		g.pr = prOf(a, "1402", branch);
		g.review = "changes_requested";
		g.checks = JSON.parse(
			`[{"name":"test (ubuntu)","state":"fail","url":"https://ci.example/1","workflow":"CI"},{"name":"lint","state":"pass","url":"https://ci.example/2","workflow":"CI"},{"name":"e2e","state":"pending","url":null,"workflow":"CI"}]`,
		);
		g.comments = JSON.parse(
			`[{"author":"reviewer","body":"The retry path still races when two refreshes start together.","path":null,"line":null,"verdict":"changes_requested","url":null,"at":"2026-11-19T10:00:00Z"},{"author":"reviewer","body":"Use the mutex here too.","path":"src/auth/refresh.ts","line":42,"url":"${a.repoUrl ?? "https://github.com/acme/app"}/pull/1402#r1","at":"2026-11-19T10:01:00Z"}]`,
		);
	} else if (a.name === "codex@apparish") g.ahead = 2;
	else if (a.pr && branch && branch !== DEFAULT) g.pr = prOf(a, a.pr, branch);
	state.set(a.id, g);
	return g;
}
export const resetGit = () => {
	state.clear();
	nextPr = FIRST_PR;
};

export function gitStatus(a: MockAgent, s: W.ChangesSummary): W.GitStatus {
	if (!s.available)
		return {
			agent: a.id,
			available: false,
			reason: s.reason === "no_cwd" ? "no_cwd" : "not_a_repo",
			root: null,
			branch: null,
			head: null,
			defaultBranch: null,
			onDefault: false,
			remote: null,
			upstream: null,
			pushTo: null,
			upstreamGone: false,
			ahead: 0,
			behind: 0,
			dirty: 0,
			conflicted: 0,
			operation: null,
			github: false,
			gh: null,
			pr: null,
		};
	const g = gitOf(a);
	const onDefault = g.branch === DEFAULT;
	return {
		agent: a.id,
		available: true,
		root: s.root,
		branch: g.branch,
		head: (0x9b7e4d2 + g.commits).toString(16),
		defaultBranch: DEFAULT,
		onDefault,
		remote: g.remote,
		upstream: g.upstream,
		pushTo: g.remote && g.branch ? `${g.remote}/${g.branch}` : null,
		upstreamGone: false,
		ahead: g.ahead,
		behind: g.behind,
		dirty: s.total,
		conflicted: 0,
		operation: null,
		github: g.github,
		gh: g.github && !onDefault ? g.gh : null,
		pr: g.gh === "ok" && !onDefault ? g.pr : null,
	};
}

export function gitPrDetails(a: MockAgent): W.GitPrDetails {
	const g = gitOf(a);
	const base = { agent: a.id, checks: [], review: null, comments: [] };
	if (!g.github) return { ...base, pr: null, reason: "no_github" };
	if (g.gh !== "ok")
		return {
			...base,
			pr: null,
			reason: g.gh === "missing" ? "gh_missing" : "gh_logged_out",
		};
	return {
		agent: a.id,
		pr: g.pr,
		checks: g.pr ? g.checks : [],
		review: g.pr ? g.review : null,
		comments: g.pr ? g.comments : [],
	};
}

const refuse = (m: string) => new GitMockError(409, "git_refused", m);
function failNext(g: MockGit, op: string) {
	if (g.fail?.op !== op) return;
	const f = g.fail;
	delete g.fail;
	throw new GitMockError(409, f.code, f.message);
}
function busyGuard(a: MockAgent, confirmed: unknown) {
	if (!confirmed && (a.status === "busy" || a.status === "needs-you"))
		throw new GitMockError(
			409,
			"confirm_busy",
			`${a.name} is working. Confirm to go ahead anyway.`,
		);
}

export function gitCommit(
	a: MockAgent,
	s: W.ChangesSummary,
	p: Record<string, unknown>,
): W.GitCommitResult {
	const g = gitOf(a);
	if (!Array.isArray(p.files) || !p.files.length)
		throw new GitMockError(400, "bad_request", "files: pick at least one file");
	if (typeof p.message !== "string" || !p.message.trim())
		throw new GitMockError(
			400,
			"bad_request",
			"message: write a commit message",
		);
	busyGuard(a, p.confirmBusy);
	failNext(g, "commit");
	if (s.total === 0)
		throw refuse("Worktree is clean. Make changes before committing.");
	if (!p.newBranch && g.branch === DEFAULT && !p.confirmDefault)
		throw new GitMockError(
			409,
			"confirm_default",
			`This commits on the default branch (${DEFAULT}).`,
		);
	const known = new Set(s.files.map((f) => f.path));
	for (const f of p.files as string[])
		if (!known.has(f))
			throw new GitMockError(404, "not_found", `no change to ${f}`);
	if (typeof p.newBranch === "string")
		Object.assign(g, {
			branch: p.newBranch,
			upstream: null,
			ahead: 0,
			pr: null,
		});
	commitChanges(a, p.files as string[]);
	g.ahead++;
	g.commits++;
	return {
		sha: (0x9b7e4d2 + g.commits).toString(16),
		branch: g.branch,
		subject: p.message.trim().split("\n")[0]!,
		files: (p.files as string[]).length,
	};
}

export function gitPush(
	a: MockAgent,
	p: Record<string, unknown>,
): W.GitPushResult {
	const g = gitOf(a);
	busyGuard(a, p.confirmBusy);
	failNext(g, "push");
	if (!g.branch)
		throw refuse("Detached HEAD: check out a branch before pushing.");
	if (!g.remote) throw refuse("This repo has no remote to push to.");
	if (g.upstream && g.behind > 0)
		throw refuse("Branch is behind upstream. Pull or rebase before pushing.");
	if (g.upstream && g.ahead === 0)
		return {
			branch: g.branch,
			remote: g.remote,
			upstream: g.upstream,
			pushed: false,
		};
	if (g.branch === DEFAULT && !p.confirmDefault)
		throw new GitMockError(
			409,
			"confirm_default",
			`This pushes the default branch (${DEFAULT}).`,
		);
	g.upstream ??= `${g.remote}/${g.branch}`;
	g.ahead = 0;
	return {
		branch: g.branch,
		remote: g.remote,
		upstream: g.upstream,
		pushed: true,
	};
}

export function gitCreatePr(
	a: MockAgent,
	p: Record<string, unknown>,
): W.GitPrResult {
	const g = gitOf(a);
	failNext(g, "pr");
	if (!g.branch || g.branch === DEFAULT)
		throw refuse("You're on the default branch. Commit on a new branch first.");
	if (!g.github) throw refuse("PRs need a GitHub remote.");
	if (g.gh === "logged_out")
		throw refuse(
			"gh is not logged in on the agent's machine. Run gh auth login.",
		);
	if (g.pr && (g.pr.state === "open" || g.pr.state === "draft"))
		return { pr: g.pr, created: false };
	if (!g.upstream || g.ahead > 0) throw refuse("Push the branch first.");
	g.pr = {
		...prOf(a, String(nextPr++), g.branch),
		title:
			typeof p.title === "string" && p.title ? p.title : `Work on ${g.branch}`,
		state: p.draft ? "draft" : "open",
	};
	g.checks = [{ name: "test", state: "pending", url: null, workflow: "CI" }];
	g.review = "review_required";
	g.comments = [];
	return { pr: g.pr, created: true };
}

export function gitControl(
	a: MockAgent,
	body: { set?: Partial<MockGit>; fail?: MockGit["fail"] },
) {
	const g = gitOf(a);
	if (body.set) Object.assign(g, body.set);
	if (body.fail) g.fail = body.fail;
	return { ok: true };
}

export const addrAgent = (raw: string) =>
	agentOr404(raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw);

export function mountGitRoutes(app: Hono) {
	app.get("/agents/:id/git/review", (c) =>
		c.json(prReview(addrAgent(c.req.param("id")))),
	);
	app.get("/agents/:id/git/review/file", (c) => {
		const path = c.req.query("path");
		if (!path) throw badRequest("path: required");
		return c.json(prReviewFile(addrAgent(c.req.param("id")), path));
	});
	for (const op of ["comment", "reply", "resolve", "review"] as const)
		app.post(`/agents/:id/git/${op}`, async (c) => {
			const raw = c.req.param("id");
			return c.json(
				prReviewAct(
					addrAgent(raw),
					op,
					await act(c, `git.${op}`, { agent: raw }),
				),
			);
		});
	app.get("/agents/:id/git/status", (c) => {
		const a = addrAgent(c.req.param("id"));
		return c.json(gitStatus(a, changesSummary(a, "worktree")));
	});
	app.get("/agents/:id/git/pr", (c) =>
		c.json(gitPrDetails(addrAgent(c.req.param("id")))),
	);
	app.post("/agents/:id/git/suggest", async (c) => {
		addrAgent(c.req.param("id"));
		const body = (await jsonBody(c.req.raw)) as { kind?: unknown } | null;
		const llm = mockIntegrationsState.value.llm;
		const base = {
			source: llm.configured ? "llm" : "heuristic",
			...(llm.configured ? { model: llm.model } : {}),
		} as const;
		return c.json(
			(body?.kind === "pr"
				? {
						...base,
						title: "Fix token refresh race with logout",
						body: "## Summary\n- Serialize token refresh with Mutex\n- Prevent stale session writes on logout",
					}
				: {
						...base,
						message: llm.configured
							? "fix(auth): serialize token refresh to avoid logout race"
							: "Update auth refresh and tests",
					}) satisfies W.GitSuggestResult,
		);
	});
	app.post("/agents/:id/git/merge", async (c) => {
		const raw = c.req.param("id");
		const a = addrAgent(raw);
		const params = await act(c, "git.merge", { agent: raw });
		const method =
			params.method === "merge" ||
			params.method === "rebase" ||
			params.method === "squash"
				? params.method
				: "squash";
		const status = gitStatus(a, changesSummary(a, "worktree"));
		const prd = gitPrDetails(a);
		if (!status.branch || status.onDefault)
			throw new GitMockError(
				409,
				"git_refused",
				"Switch to a feature branch before merging.",
			);
		if (prd.pr) gitControl(a, { set: { pr: { ...prd.pr, state: "merged" } } });
		const target = status.defaultBranch ?? "main";
		return c.json({
			ok: true,
			method,
			via: "gh",
			branch: status.branch,
			target,
			prNumber: prd.pr?.number ?? null,
			branchDeleted: params.deleteBranch !== false,
			worktreeRemoved: Boolean(params.removeWorktree),
			message: prd.pr
				? `Merged PR #${prd.pr.number} (${status.branch} -> ${target})`
				: `Merged ${status.branch} -> ${target}`,
		} satisfies W.GitMergeResult);
	});
	for (const op of ["commit", "push", "pr"] as const)
		app.post(`/agents/:id/git/${op}`, async (c) => {
			const raw = c.req.param("id");
			const a = addrAgent(raw);
			const params = await act(c, `git.${op}`, { agent: raw });
			const s = changesSummary(a, "worktree");
			if (!s.available)
				throw err(
					409,
					"git_refused",
					"The agent's folder is not a git worktree.",
				);
			return c.json(
				op === "commit"
					? gitCommit(a, s, params)
					: op === "push"
						? gitPush(a, params)
						: gitCreatePr(a, params),
			);
		});
}
