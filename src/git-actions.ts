import { access, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { readChanges } from "./changes/read.ts";
import {
	type GitResult,
	runGh,
	runGit,
	runGlab,
	worktreeRoot,
} from "./git-write.ts";
import type {
	GitCheck,
	GitCommitResult,
	GitMergeParams,
	GitMergeResult,
	GitPr,
	GitPrDetails,
	GitPushResult,
	GitReviewComment,
	GitStatus,
} from "./http/wire.ts";
import { githubSlug } from "./prs.ts";
import { fail as rpcFail } from "./rpc.ts";
import { defined } from "./service/util.ts";
import { BoundedMap } from "./util.ts";

/** Commit, push, PR, and merge in an agent's worktree via `src/git-write.ts` (reads use `mode: "read"`). */

const COMMIT_TIMEOUT_MS = 120_000;
const PUSH_TIMEOUT_MS = 150_000;
export const GH_TIMEOUT_MS = 30_000;
/** A PR lookup is kept this long (status polls must not hit GitHub each time). */
const PR_TTL_MS = 60_000;
const DETAILS_TTL_MS = 15_000;
/** How long a status read waits for gh before it answers from the cache. */
const PR_WAIT_MS = 3000;
const MAX_COMMENTS = 50;
const MAX_COMMENT_CHARS = 4000;

type Read = (args: string[]) => Promise<GitResult>;

/**
 * Reads in the worktree holding `cwd`. The root (`known`, else looked up
 * once by the first read) is shared by the rest: one git process per read,
 * not two.
 */
export function reader(cwd: string, known?: string): Read {
	let root: Promise<string | null> | undefined = known
		? Promise.resolve(known)
		: undefined;
	return async (args) => {
		root ??= worktreeRoot(cwd);
		const r = await root;
		return runGit(cwd, args, r ? { mode: "read", root: r } : { mode: "read" });
	};
}

function unavailable(
	agent: string,
	reason: NonNullable<GitStatus["reason"]>,
): GitStatus {
	return {
		agent,
		available: false,
		reason,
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
}

/** What `git status --porcelain=v2 --branch` says, plus the files it counts. */
interface Porcelain {
	/** `# branch.ab` was there: the upstream's branch exists. */
	ab: boolean;
	branch: string | null;
	head: string | null;
	upstream: string | null;
	ahead: number;
	behind: number;
	dirty: number;
	conflicted: number;
}

export function parsePorcelain(out: string): Porcelain {
	const p: Porcelain = {
		ab: false,
		branch: null,
		head: null,
		upstream: null,
		ahead: 0,
		behind: 0,
		dirty: 0,
		conflicted: 0,
	};
	const recs = out.split("\0");
	for (let i = 0; i < recs.length; i++) {
		const r = recs[i]!;
		if (!r) continue;
		if (r.startsWith("# branch.oid ")) {
			const oid = r.slice(13);
			p.head = oid === "(initial)" ? null : oid.slice(0, 7);
		} else if (r.startsWith("# branch.head ")) {
			const h = r.slice(14);
			p.branch = h === "(detached)" ? null : h;
		} else if (r.startsWith("# branch.upstream ")) p.upstream = r.slice(18);
		else if (r.startsWith("# branch.ab ")) {
			const m = /^\+(\d+) -(\d+)$/.exec(r.slice(12));
			p.ab = true;
			if (m) {
				p.ahead = Number(m[1]);
				p.behind = Number(m[2]);
			}
		} else if (r.startsWith("#")) continue;
		else {
			p.dirty++;
			if (r.startsWith("u ")) p.conflicted++;
			// A rename's record is followed by its source path.
			if (r.startsWith("2 ")) i++;
		}
	}
	return p;
}

/** One `git config --get` value, or null. */
async function config(read: Read, key: string): Promise<string | null> {
	const r = await read(["config", "--get", key]);
	return r.ok ? r.stdout.trim() || null : null;
}

/**
 * The remote a push of `branch` goes to: its pushRemote, remote.pushDefault,
 * its upstream's remote, `origin`, else the only remote. Null without one.
 */
export async function pushRemote(
	read: Read,
	branch: string | null,
): Promise<string | null> {
	const list = await read(["remote"]);
	const remotes = list.ok
		? list.stdout
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean)
		: [];
	if (remotes.length === 0) return null;
	const pick = (
		await Promise.all([
			branch ? config(read, `branch.${branch}.pushRemote`) : null,
			config(read, "remote.pushDefault"),
			branch ? config(read, `branch.${branch}.remote`) : null,
		])
	).find((r) => r && remotes.includes(r));
	if (pick) return pick;
	if (remotes.includes("origin")) return "origin";
	return remotes.length === 1 ? remotes[0]! : null;
}

/** The default branch: the remote's HEAD, else main / master that exist. */
async function defaultBranch(
	read: Read,
	remote: string | null,
): Promise<string | null> {
	if (remote) {
		const head = await read([
			"symbolic-ref",
			"-q",
			"--short",
			`refs/remotes/${remote}/HEAD`,
		]);
		const ref = head.ok ? head.stdout.trim() : "";
		if (ref.startsWith(`${remote}/`)) return ref.slice(remote.length + 1);
	}
	const refs = await read([
		"for-each-ref",
		"--format=%(refname)",
		...(remote
			? [`refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`]
			: []),
		"refs/heads/main",
		"refs/heads/master",
	]);
	const names = refs.ok ? refs.stdout.split("\n") : [];
	if (names.some((n) => /\/main$/.test(n))) return "main";
	if (names.some((n) => /\/master$/.test(n))) return "master";
	return null;
}

/** A merge, rebase, cherry-pick or revert in progress (its marker in the git dir). */
async function operation(read: Read): Promise<GitStatus["operation"]> {
	const r = await read([
		"rev-parse",
		"--git-path",
		"MERGE_HEAD",
		"--git-path",
		"rebase-merge",
		"--git-path",
		"rebase-apply",
		"--git-path",
		"CHERRY_PICK_HEAD",
		"--git-path",
		"REVERT_HEAD",
	]);
	if (!r.ok) return null;
	const [merge, rm, ra, pick, revert] = r.stdout.split("\n");
	const at = async (p: string | undefined) => {
		if (!p) return false;
		const abs = isAbsolute(p) ? p : join(r.root, p);
		return access(abs).then(
			() => true,
			() => false,
		);
	};
	if (await at(merge)) return "merge";
	if ((await at(rm)) || (await at(ra))) return "rebase";
	if (await at(pick)) return "cherry-pick";
	if (await at(revert)) return "revert";
	return null;
}

/** The repos a PR involves: where it is opened (base) and where the branch lives (head). */
export interface PrRepos {
	base: string;
	head: string;
	/** `gh`'s head selector: the branch, or `owner:branch` from a fork. */
	headRef: string;
}

export async function prRepos(
	read: Read,
	remote: string | null,
	branch: string,
): Promise<PrRepos | null> {
	if (!remote) return null;
	const url = async (name: string) => {
		const r = await read(["remote", "get-url", name]);
		return r.ok ? r.stdout.trim() : null;
	};
	const head = githubSlug(await url(remote));
	if (!head) return null;
	// A fork's PRs go to `upstream` when it is a GitHub repo.
	const up = remote === "upstream" ? null : githubSlug(await url("upstream"));
	const base = up ?? head;
	const headRef = base === head ? branch : `${head.split("/")[0]}:${branch}`;
	return { base, head, headRef };
}

// ------------------------------------------------------------------ gh

export function ghReason(r: Extract<GitResult, { ok: false }>) {
	const f = ghFailure(r);
	if (f === "none") return null;
	return f === "missing"
		? "gh_missing"
		: f === "logged_out"
			? "gh_logged_out"
			: "gh_error";
}

export function ghJson<T>(r: GitResult): T | null {
	if (!r.ok) return null;
	try {
		return JSON.parse(r.stdout) as T;
	} catch {
		return null;
	}
}

export const runGhRead = (cwd: string, args: string[], root?: string) =>
	runGh(cwd, args, {
		mode: "read",
		timeoutMs: GH_TIMEOUT_MS,
		...defined({ root }),
	});

export type GhState = NonNullable<GitStatus["gh"]>;

/** How a failed `gh` reads: not installed, logged out, no PR, or another error. */
export function ghFailure(
	r: Extract<GitResult, { ok: false }>,
): GhState | "none" {
	if (r.code === "spawn") return "missing";
	const text = `${r.stderr}\n${r.message}`;
	if (/no (open )?pull requests? found/i.test(text)) return "none";
	if (/gh auth login|not logged in|authentication|GH_TOKEN|401/i.test(text))
		return "logged_out";
	return "error";
}

export interface RawPr {
	number: number;
	url: string;
	title: string;
	state: string;
	isDraft?: boolean;
	baseRefName: string;
	headRefName: string;
}

export const PR_FIELDS =
	"number,url,title,state,isDraft,baseRefName,headRefName";

/** A link from GitHub's data, only when it is https (the app opens it). */
export const httpsUrl = (u: unknown): string | null =>
	typeof u === "string" && /^https:\/\/[^\s]+$/.test(u) ? u : null;

export function toPr(raw: RawPr): GitPr {
	const s = String(raw.state).toUpperCase();
	return {
		number: Number(raw.number),
		url: httpsUrl(raw.url) ?? "",
		title: String(raw.title ?? ""),
		state:
			s === "MERGED"
				? "merged"
				: s === "CLOSED"
					? "closed"
					: raw.isDraft
						? "draft"
						: "open",
		base: String(raw.baseRefName ?? ""),
		head: String(raw.headRefName ?? ""),
	};
}

const prCache = new BoundedMap<
	string,
	{ at: number; gh: GhState; pr: GitPr | null }
>(500);
const detailsCache = new BoundedMap<
	string,
	{ at: number; details: Omit<GitPrDetails, "agent"> }
>(500);

/** Forget cached PR reads for a worktree (after a push or a new PR). */
export function forgetPr(root: string) {
	for (const m of [prCache, detailsCache])
		for (const k of m.keys()) if (k.startsWith(`${root}\0`)) m.delete(k);
}

export interface PrLocated {
	cwd: string;
	root: string;
	repos: PrRepos;
}

export async function locatePr(cwd: string | null): Promise<PrLocated | null> {
	if (!cwd) return null;
	const read = reader(cwd);
	const head = await read(["symbolic-ref", "-q", "--short", "HEAD"]);
	if (!head.ok) return null;
	const branch = head.stdout.trim();
	if (!branch) return null;
	const repos = await prRepos(read, await pushRemote(read, branch), branch);
	return repos ? { cwd, root: head.root, repos } : null;
}

export const prKey = (root: string, repos: PrRepos) =>
	`${root}\0${repos.base}\0${repos.headRef}`;

async function lookupPr(
	cwd: string,
	root: string,
	repos: PrRepos,
	fresh = false,
): Promise<{ gh: GhState; pr: GitPr | null }> {
	const key = prKey(root, repos);
	const hit = prCache.get(key);
	if (!fresh && hit && Date.now() - hit.at < PR_TTL_MS) return hit;
	const r = await runGh(
		cwd,
		["pr", "view", repos.headRef, "--repo", repos.base, "--json", PR_FIELDS],
		{ mode: "read", timeoutMs: GH_TIMEOUT_MS, root },
	);
	let out: { gh: GhState; pr: GitPr | null };
	if (r.ok) {
		try {
			out = { gh: "ok", pr: toPr(JSON.parse(r.stdout) as RawPr) };
		} catch {
			out = { gh: "error", pr: null };
		}
	} else {
		const f = ghFailure(r);
		out = f === "none" ? { gh: "ok", pr: null } : { gh: f, pr: null };
	}
	prCache.set(key, { at: Date.now(), ...out });
	return out;
}

// -------------------------------------------------------------- status

/** Everything the git actions need about the worktree holding `cwd`. */
export async function gitStatus(
	agent: string,
	cwd: string | null,
	opts: { pr?: boolean } = {},
): Promise<GitStatus> {
	if (!cwd) return unavailable(agent, "no_cwd");
	const read = reader(cwd);
	const st = await read([
		"status",
		"--porcelain=v2",
		"--branch",
		"-z",
		"--untracked-files=normal",
		"--ignore-submodules=dirty",
	]);
	if (!st.ok)
		return unavailable(
			agent,
			st.code === "not_a_worktree" ? "not_a_repo" : "git_failed",
		);
	const p = parsePorcelain(st.stdout);
	const remote = await pushRemote(read, p.branch);
	const [def, op, repos] = await Promise.all([
		defaultBranch(read, remote),
		operation(read),
		p.branch ? prRepos(read, remote, p.branch) : Promise.resolve(null),
	]);
	// A push goes to the same-named branch on the push remote, never to an
	// upstream with another name (`checkout -b feat origin/main` tracks main).
	const pushTo = remote && p.branch ? `${remote}/${p.branch}` : null;
	const tracking = !!pushTo && p.upstream === pushTo && p.ab;
	const status: GitStatus = {
		agent,
		available: true,
		root: st.root,
		branch: p.branch,
		head: p.head,
		defaultBranch: def,
		onDefault: !!p.branch && p.branch === def,
		remote,
		upstream: p.upstream,
		pushTo,
		upstreamGone: !!p.upstream && !p.ab,
		// Counts only against the branch a push goes to (see pushTo).
		ahead: tracking ? p.ahead : 0,
		behind: tracking ? p.behind : 0,
		dirty: p.dirty,
		conflicted: p.conflicted,
		operation: op,
		github: !!repos,
		gh: null,
		pr: null,
	};
	if (repos && opts.pr !== false && !status.onDefault) {
		// GitHub may be slow: wait a little, else answer from the last lookup
		// (the one running fills the cache for the next poll).
		const lookup = lookupPr(cwd, st.root, repos);
		const r = await Promise.race([
			lookup,
			new Promise<null>((ok) => setTimeout(ok, PR_WAIT_MS, null).unref?.()),
		]);
		const got = r ?? prCache.get(prKey(st.root, repos)) ?? null;
		status.gh = got?.gh ?? null;
		status.pr = got?.pr ?? null;
	}
	return status;
}

// ----------------------------------------------------------------- PR details

export interface RawCheck {
	__typename?: string;
	name?: string;
	context?: string;
	status?: string;
	conclusion?: string | null;
	state?: string;
	detailsUrl?: string | null;
	targetUrl?: string | null;
	workflowName?: string | null;
}

export function checkOf(c: RawCheck): GitCheck {
	const name = String(c.name ?? c.context ?? "check");
	const url = httpsUrl(c.detailsUrl ?? c.targetUrl);
	const workflow = c.workflowName || null;
	let state: GitCheck["state"];
	if (c.__typename === "StatusContext" || (c.state && !c.status)) {
		const s = String(c.state).toUpperCase();
		state =
			s === "SUCCESS"
				? "pass"
				: s === "FAILURE" || s === "ERROR"
					? "fail"
					: "pending";
	} else if (String(c.status).toUpperCase() !== "COMPLETED") state = "pending";
	else {
		const k = String(c.conclusion ?? "").toUpperCase();
		state =
			k === "SUCCESS"
				? "pass"
				: k === "SKIPPED" || k === "NEUTRAL"
					? "skipped"
					: "fail";
	}
	return { name, state, url, workflow };
}

const clip = (s: unknown) => String(s ?? "").slice(0, MAX_COMMENT_CHARS);

export const REVIEW_VERDICT = {
	APPROVED: "approved",
	CHANGES_REQUESTED: "changes_requested",
} as const;
export const REVIEW_DECISION = {
	...REVIEW_VERDICT,
	REVIEW_REQUIRED: "review_required",
} as const;

export interface RawReview {
	author?: { login?: string };
	body?: string;
	state?: string;
	submittedAt?: string;
}

export function parseReviews(
	raw: RawReview[],
	max: number,
	includeEmptyApproved = false,
): GitReviewComment[] {
	const out: GitReviewComment[] = [];
	for (const rv of raw) {
		const s = String(rv.state ?? "").toUpperCase();
		if (
			!rv.body?.trim() &&
			s !== "CHANGES_REQUESTED" &&
			(!includeEmptyApproved || s !== "APPROVED")
		)
			continue;
		out.push({
			author: String(rv.author?.login ?? "someone"),
			body: clip(rv.body),
			path: null,
			line: null,
			verdict: REVIEW_VERDICT[s as keyof typeof REVIEW_VERDICT] ?? "commented",
			url: null,
			at: rv.submittedAt ?? null,
		});
	}
	return out.slice(-max);
}

export async function prDetails(
	agent: string,
	cwd: string | null,
): Promise<GitPrDetails> {
	const empty = (
		reason?: GitPrDetails["reason"],
		message?: string,
	): GitPrDetails => ({
		agent,
		pr: null,
		...defined({ reason, message }),
		checks: [],
		review: null,
		comments: [],
	});
	const at = await locatePr(cwd);
	if (!at) return empty(cwd ? undefined : "no_github");
	const key = prKey(at.root, at.repos);
	const hit = detailsCache.get(key);
	if (hit && Date.now() - hit.at < DETAILS_TTL_MS)
		return { agent, ...hit.details };
	const r = await runGhRead(
		at.cwd,
		[
			"pr",
			"view",
			at.repos.headRef,
			"--repo",
			at.repos.base,
			"--json",
			`${PR_FIELDS},reviewDecision,statusCheckRollup,reviews`,
		],
		at.root,
	);
	if (!r.ok) {
		const reason = ghReason(r);
		return reason ? empty(reason, r.message) : empty();
	}
	const raw = ghJson<
		RawPr & {
			reviewDecision?: string;
			statusCheckRollup?: RawCheck[];
			reviews?: RawReview[];
		}
	>(r);
	if (!raw) return empty("gh_error", "gh sent something unreadable");
	const pr = toPr(raw);
	const d = String(raw.reviewDecision ?? "").toUpperCase();
	const comments = parseReviews(raw.reviews ?? [], MAX_COMMENTS);
	// Inline review comments (not in `gh pr view`'s fields).
	const inline = await runGh(
		at.cwd,
		[
			"api",
			"-X",
			"GET",
			`repos/${at.repos.base}/pulls/${pr.number}/comments`,
			"-f",
			"per_page=100",
		],
		{ mode: "read", timeoutMs: GH_TIMEOUT_MS, root: at.root },
	);
	if (inline.ok)
		try {
			const list = JSON.parse(inline.stdout) as {
				user?: { login?: string };
				body?: string;
				path?: string;
				line?: number | null;
				original_line?: number | null;
				html_url?: string;
				created_at?: string;
			}[];
			for (const c of list.slice(-MAX_COMMENTS))
				comments.push({
					author: String(c.user?.login ?? "someone"),
					body: clip(c.body),
					path: c.path ? String(c.path) : null,
					line: Number(c.line ?? c.original_line) || null,
					url: httpsUrl(c.html_url),
					at: c.created_at ?? null,
				});
		} catch {}
	const details: Omit<GitPrDetails, "agent"> = {
		pr,
		checks: (raw.statusCheckRollup ?? []).map(checkOf),
		review: REVIEW_DECISION[d as keyof typeof REVIEW_DECISION] ?? null,
		comments: comments.slice(-MAX_COMMENTS),
	};
	detailsCache.set(key, { at: Date.now(), details });
	return { agent, ...details };
}

// ----------------------------------------------------------------- acting

function fail(r: Extract<GitResult, { ok: false }>, what: string): never {
	if (r.code === "not_a_worktree")
		rpcFail("not_found", "the agent's folder is not a git worktree");
	rpcFail("git_failed", r.message || `${what} failed`);
}

function refuse(message: string): never {
	rpcFail("git_refused", message);
}

/** Guards every write shares: an operation in progress, conflicts. */
function writable(s: GitStatus) {
	if (!s.available)
		refuse(
			s.reason === "no_cwd"
				? "This agent has no folder."
				: "The agent's folder is not a git worktree.",
		);
	if (s.operation)
		refuse(
			`A ${s.operation} is in progress. Finish or abort it in the terminal first.`,
		);
	if (s.conflicted) refuse("Resolve the merge conflicts first.");
}

export async function commit(
	cwd: string | null,
	p: {
		files: string[];
		message: string;
		newBranch?: string;
		confirmDefault?: boolean;
	},
): Promise<GitCommitResult> {
	const s = await gitStatus("", cwd, { pr: false });
	writable(s);
	const dir = cwd as string;
	// One operation, one worktree: every step reuses the status's root.
	const root = s.root as string;
	if (s.dirty === 0)
		refuse("Worktree is clean. Make changes before committing.");
	if (!p.newBranch && !s.branch)
		refuse("Detached HEAD: commit on a new branch.");
	if (!p.newBranch && s.onDefault && !p.confirmDefault)
		rpcFail(
			"confirm_default",
			`This commits on the default branch (${s.branch}).`,
		);
	// Only files the operator saw: what the worktree summary lists now.
	const { summary } = await readChanges(dir, "worktree", "user");
	const known = new Map<string, { staged: boolean; oldPath?: string }>();
	for (const f of summary.files) {
		known.set(f.path, {
			staged: f.staged,
			...defined({ oldPath: f.oldPath }),
		});
		if (f.oldPath) known.set(f.oldPath, { staged: f.staged });
	}
	const paths = new Set<string>();
	for (const f of p.files) {
		const k = known.get(f);
		if (!k) rpcFail("not_found", `no change to ${f}`);
		paths.add(f);
		if (k.oldPath) paths.add(k.oldPath);
	}
	const list = [...paths];
	if (p.newBranch) {
		const ok = await runGit(
			dir,
			["check-ref-format", "--branch", p.newBranch],
			{ mode: "read", root },
		);
		if (!ok.ok) refuse(`"${p.newBranch}" is not a valid branch name.`);
		const sw = await runGit(dir, ["switch", "-c", p.newBranch], { root });
		if (!sw.ok) fail(sw, "creating the branch");
	}
	// A commit that fails leaves the worktree where it was: on its branch
	// (or detached HEAD), without the new branch, so a retry can create it.
	const undoBranch = async () => {
		if (!p.newBranch) return;
		const back = await runGit(dir, ["switch", "-q", "-"], { root });
		if (back.ok)
			await runGit(dir, ["branch", "-q", "-D", p.newBranch], { root });
	};
	// Stage exactly these paths, then commit only them: what the agent (or
	// anyone) staged for other files stays staged and out of this commit.
	// A staged rename's old path is in neither the index nor the worktree
	// any more: commit it, but don't `add` it (git would not match it).
	const add = await runGit(dir, ["add", "-A", "--", ...p.files], { root });
	if (!add.ok) {
		await undoBranch();
		fail(add, "staging");
	}
	const c = await runGit(
		dir,
		["commit", "-q", "--no-edit", "-m", p.message, "--", ...list],
		{ timeoutMs: COMMIT_TIMEOUT_MS, root },
	);
	if (!c.ok) {
		// Put back what was not staged before (a hook said no, a signing failure).
		const unstaged = list.filter((f) => known.get(f)?.staged === false);
		if (unstaged.length)
			await runGit(dir, ["reset", "-q", "--", ...unstaged], {
				root,
			});
		await undoBranch();
		fail(c, "commit");
	}
	const head = await runGit(dir, ["log", "-1", "--format=%h%x00%s"], {
		mode: "read",
		root,
	});
	const [sha = "", subject = ""] = head.ok
		? head.stdout.trim().split("\0")
		: [];
	return {
		sha,
		branch: p.newBranch ?? s.branch,
		subject,
		files: p.files.length,
	};
}

/** The upstream is the push target and its branch exists. */
const isTracking = (s: GitStatus) =>
	!!s.pushTo && s.upstream === s.pushTo && !s.upstreamGone;

export async function push(
	cwd: string | null,
	p: { confirmDefault?: boolean },
): Promise<GitPushResult> {
	const s = await gitStatus("", cwd, { pr: false });
	writable(s);
	const dir = cwd as string;
	const branch = s.branch;
	if (!branch) refuse("Detached HEAD: check out a branch before pushing.");
	if (!s.head) refuse("There are no commits to push yet.");
	if (!s.remote || !s.pushTo) refuse("This repo has no remote to push to.");
	const remote = s.remote;
	// The branch tracks its push target: ahead/behind count against it.
	const tracking = isTracking(s);
	if (tracking && s.ahead > 0 && s.behind > 0)
		refuse("Branch has diverged from upstream. Rebase or merge first.");
	if (tracking && s.behind > 0)
		refuse("Branch is behind upstream. Pull or rebase before pushing.");
	if (tracking && s.ahead === 0)
		return { branch, remote, upstream: s.pushTo, pushed: false };
	// The target is the same-named branch: the default branch only when
	// this is it.
	if (s.onDefault && !p.confirmDefault)
		rpcFail("confirm_default", `This pushes the default branch (${branch}).`);
	// Never to an upstream with another name: to `<remote>/<branch>`, which
	// becomes the upstream (also when the old upstream's branch is gone).
	const target = `HEAD:refs/heads/${branch}`;
	const args = tracking
		? ["push", "--porcelain", remote, target]
		: ["push", "--porcelain", "--set-upstream", remote, target];
	const r = await runGit(dir, args, {
		timeoutMs: PUSH_TIMEOUT_MS,
		root: s.root as string,
	});
	if (!r.ok) {
		if (r.code !== "failed") fail(r, "push");
		rpcFail("git_failed", pushError(r.stdout, r.stderr, r.message));
	}
	if (s.root) forgetPr(s.root);
	return {
		branch,
		remote,
		upstream: s.pushTo,
		pushed: true,
	};
}

/**
 * The useful part of a failed push: what the remote said and why the ref
 * was refused, or the credential problem, before git's generic last line.
 */
export function pushError(
	stdout: string,
	stderr: string,
	fallback: string,
): string {
	const err = stderr.split("\n").map((l) => l.trim());
	const auth = err.find((l) =>
		/permission denied|authentication failed|could not read username|terminal prompts disabled|host key verification failed|could not resolve host/i.test(
			l,
		),
	);
	if (auth) return auth.slice(0, 500);
	const remote = err
		.filter((l) => l.startsWith("remote:"))
		.map((l) => l.slice(7).trim())
		.filter((l) => l && !/^-+$/.test(l));
	// --porcelain: "!\t<from>:<to>\t[rejected] (non-fast-forward)".
	const refused = stdout
		.split("\n")
		.find((l) => l.startsWith("!"))
		?.split("\t")
		.at(-1)
		?.trim();
	const why = refused
		? (/\(([^)]+)\)\s*$/.exec(refused)?.[1] ?? refused.replace(/[[\]]/g, ""))
		: "";
	const said = remote.slice(-3).join(" ");
	const msg = said
		? `Push rejected: ${said}${why ? ` (${why})` : ""}`
		: why
			? `Push rejected (${why})`
			: fallback;
	return msg.slice(0, 500);
}

export async function createPr(
	cwd: string | null,
	p: { title?: string; body?: string; draft?: boolean },
): Promise<{ pr: GitPr; created: boolean }> {
	const s = await gitStatus("", cwd, { pr: false });
	if (!s.available) writable(s);
	const dir = cwd as string;
	const branch = s.branch;
	if (!branch) refuse("Detached HEAD: check out a branch first.");
	if (s.onDefault || !s.defaultBranch)
		refuse(
			s.onDefault
				? "You're on the default branch. Commit on a new branch first."
				: "No default branch found to open a PR against.",
		);
	const root = s.root as string;
	const repos = await prRepos(reader(dir, root), s.remote, branch);
	if (!repos) refuse("PRs need a GitHub remote.");
	const existing = await lookupPr(dir, root, repos, true);
	if (existing.gh === "missing")
		refuse("gh is not installed on the agent's machine.");
	if (existing.gh === "logged_out")
		refuse("gh is not logged in on the agent's machine. Run gh auth login.");
	if (existing.pr?.state === "open" || existing.pr?.state === "draft")
		return { pr: existing.pr, created: false };
	if (!isTracking(s) || s.ahead > 0) refuse("Push the branch first.");
	const args = [
		"pr",
		"create",
		"--repo",
		repos.base,
		"--head",
		repos.headRef,
		"--base",
		s.defaultBranch,
	];
	if (p.title?.trim()) args.push("--title", p.title, "--body", p.body ?? "");
	else args.push("--fill");
	if (p.draft) args.push("--draft");
	const r = await runGh(dir, args, { timeoutMs: GH_TIMEOUT_MS * 2, root });
	if (!r.ok) fail(r, "gh pr create");
	forgetPr(root);
	const after = await lookupPr(dir, root, repos, true);
	if (after.pr) return { pr: after.pr, created: true };
	// gh printed the URL but the lookup lags: build the PR from the URL.
	const url = /https:\/\/\S+\/pull\/(\d+)/.exec(r.stdout);
	if (!url) rpcFail("git_failed", "gh created no PR");
	return {
		pr: {
			number: Number(url[1]),
			url: url[0],
			title: p.title ?? "",
			state: p.draft ? "draft" : "open",
			base: s.defaultBranch,
			head: branch,
		},
		created: true,
	};
}

async function resolveWorktreeOrigin(root: string): Promise<{
	linked: boolean;
	mainRoot: string | null;
}> {
	const [gd, wt] = await Promise.all([
		runGit(root, ["rev-parse", "--git-dir"], { mode: "read", root }),
		runGit(root, ["worktree", "list", "--porcelain"], { mode: "read", root }),
	]);
	const resolvedRoot = await realpath(root).catch(() => root);
	let mainRoot: string | null = null;
	if (wt.ok) {
		const first = wt.stdout
			.split("\n")
			.find((l) => l.startsWith("worktree "))
			?.slice("worktree ".length)
			.trim();
		if (first) mainRoot = await realpath(first).catch(() => first);
	}
	if (gd.ok && gd.stdout.trim()) {
		const gitDir = resolve(root, gd.stdout.trim());
		const commonRes = await runGit(root, ["rev-parse", "--git-common-dir"], {
			mode: "read",
			root,
		});
		if (commonRes.ok && commonRes.stdout.trim()) {
			const commonDir = resolve(root, commonRes.stdout.trim());
			const linked = gitDir !== commonDir;
			return { linked, mainRoot };
		}
	}
	return {
		linked: !!mainRoot && mainRoot !== resolvedRoot,
		mainRoot,
	};
}

function isGitLabRemoteUrl(url: string | null): boolean {
	if (!url) return false;
	return /(?:^|[@/])([^/:]*gitlab[^/:]*|gitlab\.com)[:/]/i.test(url.trim());
}

/**
 * Merges the current branch/PR via GitHub (`gh`), GitLab (`glab`), or local
 * git merge into the default branch, and optionally removes a linked worktree
 * and deletes the merged branch.
 */
export async function mergeBranchOrPr(
	cwd: string | null,
	p: GitMergeParams,
): Promise<GitMergeResult> {
	const s = await gitStatus("", cwd, { pr: true });
	writable(s);
	const dir = cwd as string;
	const root = s.root as string;
	const branch = s.branch;
	if (!branch) refuse("Detached HEAD: check out a branch before merging.");
	if (s.onDefault) refuse("Cannot merge the default branch into itself.");
	const method = p.method ?? "squash";
	const target = s.defaultBranch ?? "main";
	const { linked, mainRoot } = await resolveWorktreeOrigin(root);
	const resolvedRoot = await realpath(root).catch(() => root);
	const deleteBranch = p.deleteBranch === true;
	const removeWorktree = p.removeWorktree === true;
	if (removeWorktree && (!linked || !mainRoot || mainRoot === resolvedRoot)) {
		refuse(
			"Cannot remove the primary repository checkout; only linked worktrees can be removed.",
		);
	}
	if (removeWorktree && s.dirty > 0) {
		refuse(
			"Worktree has uncommitted changes. Commit or discard them before removing.",
		);
	}

	let via: "gh" | "glab" | "local" = "local";
	let prNumber: number | null = null;
	let mergedRemote = false;

	if (s.pr && (s.pr.state === "open" || s.pr.state === "draft")) {
		if (s.pr.state === "draft")
			refuse("PR is a draft. Mark it ready for review before merging.");
		const repos = await prRepos(reader(dir, root), s.remote, branch);
		const args = ["pr", "merge", String(s.pr.number), `--${method}`];
		if (repos) args.push("--repo", repos.base);
		// Let our post-merge cleanup handle branch deletion safely for linked worktrees.
		if (deleteBranch && !linked && !removeWorktree)
			args.push("--delete-branch");
		const res = await runGh(dir, args, {
			timeoutMs: GH_TIMEOUT_MS * 2,
			root,
		});
		if (!res.ok) fail(res, "gh pr merge");
		via = "gh";
		prNumber = s.pr.number;
		mergedRemote = true;
	} else {
		const rUrl = s.remote
			? await runGit(dir, ["remote", "get-url", s.remote], {
					mode: "read",
					root,
				})
			: null;
		if (rUrl?.ok && isGitLabRemoteUrl(rUrl.stdout)) {
			const mrView = await runGlab(dir, ["mr", "view", "--output", "json"], {
				mode: "read",
				timeoutMs: GH_TIMEOUT_MS,
				root,
			});
			if (mrView.ok) {
				let mrIid: number | null = null;
				try {
					const parsed = JSON.parse(mrView.stdout) as { iid?: number };
					if (typeof parsed.iid === "number") mrIid = parsed.iid;
				} catch {}
				const args = ["mr", "merge", "--yes"];
				if (method === "squash") args.push("--squash");
				else if (method === "rebase") args.push("--rebase");
				if (deleteBranch && !linked && !removeWorktree)
					args.push("--remove-source-branch");
				const mrMerge = await runGlab(dir, args, {
					timeoutMs: GH_TIMEOUT_MS * 2,
					root,
				});
				if (!mrMerge.ok) fail(mrMerge, "glab mr merge");
				via = "glab";
				prNumber = mrIid;
				mergedRemote = true;
			}
		}
	}

	let localSwitched = false;
	if (!mergedRemote) {
		if (s.dirty > 0)
			refuse("Commit or discard uncommitted changes before merging locally.");
		const targetTree = linked && mainRoot ? mainRoot : root;
		if (targetTree !== resolvedRoot) {
			const mainSt = await runGit(targetTree, ["status", "--porcelain"], {
				mode: "read",
				root: targetTree,
			});
			if (mainSt.ok && mainSt.stdout.trim())
				refuse(
					"Main worktree has uncommitted changes. Clean it before merging locally.",
				);
		}
		if (method === "rebase") {
			const rb = await runGit(dir, ["rebase", target], {
				timeoutMs: COMMIT_TIMEOUT_MS,
				root,
			});
			if (!rb.ok) {
				await runGit(dir, ["rebase", "--abort"], { root });
				fail(rb, "rebase onto target branch");
			}
		}
		const targetGit = (args: string[], timeoutMs = COMMIT_TIMEOUT_MS) =>
			runGit(targetTree, args, { timeoutMs, root: targetTree });
		const sw = await targetGit(["checkout", target], undefined);
		if (!sw.ok) fail(sw, `checkout ${target}`);
		if (targetTree === resolvedRoot) localSwitched = true;
		const abortMerge = async (
			res: Extract<GitResult, { ok: false }>,
			abortArgs: string[],
			what: string,
		): Promise<never> => {
			await targetGit(abortArgs, undefined);
			if (localSwitched) await targetGit(["checkout", branch], undefined);
			fail(res, what);
		};
		if (method === "squash") {
			const mg = await targetGit(["merge", "--squash", branch]);
			if (!mg.ok) await abortMerge(mg, ["reset", "--merge"], "squash merge");
			const cm = await targetGit([
				"commit",
				"--no-edit",
				"-m",
				`Merge ${branch} (squash)`,
			]);
			if (!cm.ok) fail(cm, "commit squash merge");
		} else if (method === "rebase") {
			const ff = await targetGit(["merge", "--ff-only", branch]);
			if (!ff.ok) fail(ff, "fast-forward merge");
		} else {
			const mg = await targetGit(["merge", "--no-ff", "--no-edit", branch]);
			if (!mg.ok) await abortMerge(mg, ["merge", "--abort"], "merge");
		}
	}

	let worktreeRemoved = false;
	if (removeWorktree && linked && mainRoot) {
		const rm = await runGit(mainRoot, ["worktree", "remove", resolvedRoot], {
			root: mainRoot,
		});
		if (!rm.ok) fail(rm, "removing worktree");
		worktreeRemoved = true;
	}

	let branchDeleted = false;
	if (deleteBranch) {
		const branchHost = linked && mainRoot ? mainRoot : root;
		// When merging via gh/glab in the same primary worktree without switching,
		// switch to target first so git allows deleting the feature branch.
		if (
			branchHost === resolvedRoot &&
			!localSwitched &&
			!worktreeRemoved &&
			s.dirty === 0
		) {
			await runGit(branchHost, ["checkout", target], { root: branchHost });
		}
		if (
			worktreeRemoved ||
			branchHost !== resolvedRoot ||
			localSwitched ||
			s.dirty === 0
		) {
			const del = await runGit(branchHost, ["branch", "-D", branch], {
				root: branchHost,
			});
			branchDeleted = del.ok;
		}
	}

	forgetPr(root);
	const parts = [
		via === "gh"
			? `Merged PR #${prNumber} (${method})`
			: via === "glab"
				? `Merged MR !${prNumber ?? ""} (${method})`
				: `Merged ${branch} into ${target} (${method})`,
	];
	if (worktreeRemoved) parts.push("removed worktree");
	if (branchDeleted) parts.push(`deleted ${branch}`);
	return {
		ok: true,
		method,
		via,
		branch,
		target,
		...(prNumber !== null ? { prNumber } : {}),
		branchDeleted,
		worktreeRemoved,
		message: parts.join(" · "),
	};
}
