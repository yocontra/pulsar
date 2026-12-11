import {
	checkOf,
	forgetPr,
	GH_TIMEOUT_MS,
	ghFailure,
	ghJson,
	ghReason,
	httpsUrl,
	locatePr,
	PR_FIELDS,
	type PrLocated,
	parseReviews,
	prKey,
	type RawCheck,
	type RawPr,
	type RawReview,
	REVIEW_DECISION,
	runGhRead,
	toPr,
} from "./git-actions.ts";
import { type GitResult, runGh } from "./git-write.ts";
import type {
	GitCommentParams,
	GitPrReview,
	GitReplyParams,
	GitResolveParams,
	GitReviewFile,
	GitReviewParams,
	GitReviewPatch,
	GitReviewThread,
} from "./http/wire.ts";
import { fail } from "./rpc.ts";
import { defined } from "./service/util.ts";

/** PR review reads (files, GraphQL threads, checks, reviews) and writes via `gh`. Operator text uses `-f` only. */

const REVIEW_TTL_MS = 15_000;
const FILE_PAGES = 3;
const PAGE = 100;
const MAX_PATCH = 512 * 1024;
const MAX_BODY_CHARS = 20_000;
const MAX_REVIEWS = 50;
const PATCH_SETS = 8;

export const NODE_ID = /^[A-Za-z0-9_=-]{1,200}$/;
export const SHA = /^[0-9a-f]{40}$/;

const clip = (s: unknown, max = MAX_BODY_CHARS) =>
	String(s ?? "").slice(0, max);

type Patches = Map<string, { patch: string | null; tooLarge: boolean }>;

const reviewCache = new Map<
	string,
	{ at: number; review: Omit<GitPrReview, "agent"> }
>();
const patchCache = new Map<string, Patches>();

const keyOf = (l: PrLocated) => prKey(l.root, l.repos);

export function forgetReview(root: string) {
	for (const m of [reviewCache, patchCache])
		for (const k of m.keys()) if (k.startsWith(`${root}\0`)) m.delete(k);
	forgetPr(root);
}

const gh = (cwd: string, args: string[], write = false) =>
	write ? runGh(cwd, args, { timeoutMs: GH_TIMEOUT_MS }) : runGhRead(cwd, args);

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){viewerDidAuthor reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated viewerCanResolve viewerCanUnresolve viewerCanReply path line startLine originalLine diffSide comments(first:100){totalCount nodes{databaseId author{login} body createdAt url}}}}}}}`;
/** Pages of 100 review threads read at most; past that, `threadsTruncated`. */
const THREAD_PAGES = 5;

interface RawThread {
	id?: string;
	isResolved?: boolean;
	isOutdated?: boolean;
	viewerCanResolve?: boolean;
	viewerCanUnresolve?: boolean;
	viewerCanReply?: boolean;
	path?: string;
	line?: number | null;
	startLine?: number | null;
	originalLine?: number | null;
	diffSide?: string;
	comments?: {
		totalCount?: number;
		nodes?: {
			databaseId?: number;
			author?: { login?: string } | null;
			body?: string;
			createdAt?: string;
			url?: string;
		}[];
	};
}

const num = (v: unknown) =>
	Number.isInteger(v) && Number(v) > 0 ? Number(v) : null;

export function threadOf(t: RawThread): GitReviewThread | null {
	if (!t.id || !NODE_ID.test(t.id) || !t.path) return null;
	const resolved = !!t.isResolved;
	const shown = t.comments?.nodes?.length ?? 0;
	const more = Number(t.comments?.totalCount ?? 0) - shown;
	return {
		id: t.id,
		path: String(t.path),
		line: num(t.line),
		startLine: num(t.startLine),
		originalLine: num(t.originalLine),
		side: t.diffSide === "LEFT" ? "LEFT" : "RIGHT",
		outdated: !!t.isOutdated,
		resolved,
		canResolve: resolved ? !!t.viewerCanUnresolve : !!t.viewerCanResolve,
		canReply: !!t.viewerCanReply,
		comments: (t.comments?.nodes ?? []).map((c) => ({
			id: Number(c.databaseId) || 0,
			author: String(c.author?.login ?? "someone"),
			body: clip(c.body),
			at: c.createdAt ?? null,
			url: httpsUrl(c.url),
		})),
		...(more > 0 ? { moreComments: more } : {}),
	};
}

/**
 * Every review thread, a page of 100 at a time, up to THREAD_PAGES pages:
 * a thread left unread would hide feedback, so `more` says some were.
 */
const graphqlArgs = (query: string, fields: string[]) => [
	"api",
	"graphql",
	"-f",
	`query=${query}`,
	...fields,
];

async function readThreads(at: PrLocated, number: number) {
	const [owner, name] = at.repos.base.split("/") as [string, string];
	const threads: GitReviewThread[] = [];
	let after: string | null = null;
	let own = false;
	for (let page = 0; page < THREAD_PAGES; page++) {
		const r = await gh(
			at.cwd,
			graphqlArgs(THREADS_QUERY, [
				"-f",
				`owner=${owner}`,
				"-f",
				`name=${name}`,
				"-F",
				`number=${number}`,
				...(after ? ["-f", `after=${after}`] : []),
			]),
		);
		const pr = ghJson<{
			data?: {
				repository?: {
					pullRequest?: {
						viewerDidAuthor?: boolean;
						reviewThreads?: {
							pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
							nodes?: RawThread[];
						};
					};
				};
			};
		}>(r)?.data?.repository?.pullRequest;
		if (!r.ok || !pr)
			return {
				ok: false,
				message: r.ok ? "gh sent something unreadable" : r.message,
				own,
				threads,
				more: page > 0,
			};
		if (page === 0) own = !!pr.viewerDidAuthor;
		for (const t of pr.reviewThreads?.nodes ?? []) {
			const x = threadOf(t);
			if (x) threads.push(x);
		}
		const info = pr.reviewThreads?.pageInfo;
		const next = typeof info?.endCursor === "string" ? info.endCursor : null;
		if (!info?.hasNextPage || !next || next.length > 400)
			return { ok: true, message: "", own, threads, more: false };
		after = next;
	}
	return { ok: true, message: "", own, threads, more: true };
}

interface RawFile {
	filename?: string;
	previous_filename?: string;
	status?: string;
	additions?: number;
	deletions?: number;
	changes?: number;
	patch?: string;
}

export function fileOf(f: RawFile): {
	file: GitReviewFile;
	patch: string | null;
} | null {
	if (!f.filename) return null;
	const s = String(f.status);
	const patch = typeof f.patch === "string" ? f.patch : null;
	const big = patch !== null && patch.length > MAX_PATCH;
	// No patch: GitHub left it out (too large) when lines changed; else a
	// binary or empty file, or a pure rename (GitHub doesn't say which).
	const noPatch = patch === null;
	const counted = Number(f.changes ?? 0) > 0;
	return {
		file: {
			path: String(f.filename),
			oldPath: f.previous_filename ? String(f.previous_filename) : null,
			status:
				s === "added"
					? "added"
					: s === "removed"
						? "removed"
						: s === "renamed"
							? "renamed"
							: "modified",
			added: Number(f.additions) || 0,
			removed: Number(f.deletions) || 0,
			binary: false,
			tooLarge: big || (noPatch && counted),
		},
		patch: big ? null : patch,
	};
}

/** A review with no PR: why, if known. */
export const empty = (
	agent: string,
	reason?: GitPrReview["reason"],
	message?: string,
): GitPrReview => ({
	agent,
	pr: null,
	...defined({ reason, message }),
	head: null,
	body: "",
	author: null,
	ownPr: false,
	checks: [],
	review: null,
	reviews: [],
	files: [],
	truncated: false,
	threads: [],
	threadsTruncated: false,
});

export async function prReview(
	agent: string,
	cwd: string | null,
	fresh = false,
): Promise<GitPrReview> {
	const at = await locatePr(cwd);
	if (!at) return empty(agent, cwd ? undefined : "no_github");
	const key = keyOf(at);
	const hit = reviewCache.get(key);
	if (!fresh && hit && Date.now() - hit.at < REVIEW_TTL_MS)
		return { agent, ...hit.review };
	const { repos } = at;
	const view = await gh(at.cwd, [
		"pr",
		"view",
		repos.headRef,
		"--repo",
		repos.base,
		"--json",
		`${PR_FIELDS},body,headRefOid,author,reviewDecision,statusCheckRollup,reviews,changedFiles`,
	]);
	if (!view.ok) {
		const reason = ghReason(view);
		return reason ? empty(agent, reason, view.message) : empty(agent);
	}
	const raw = ghJson<
		RawPr & {
			body?: string;
			headRefOid?: string;
			author?: { login?: string };
			reviewDecision?: string;
			statusCheckRollup?: RawCheck[];
			reviews?: RawReview[];
			changedFiles?: number;
		}
	>(view);
	if (!raw) return empty(agent, "gh_error", "gh sent something unreadable");
	const pr = toPr(raw);
	const head =
		typeof raw.headRefOid === "string" && SHA.test(raw.headRefOid)
			? raw.headRefOid
			: null;
	const [threadsRes, filesRes] = await Promise.all([
		readThreads(at, pr.number),
		readFiles(at, pr.number),
	]);
	const threads = threadsRes.threads;
	const d = String(raw.reviewDecision ?? "").toUpperCase();
	const review: Omit<GitPrReview, "agent"> = {
		pr,
		head,
		body: clip(raw.body, 60_000),
		author: raw.author?.login ? String(raw.author.login) : null,
		ownPr: threadsRes.own,
		checks: (raw.statusCheckRollup ?? []).map(checkOf),
		review: REVIEW_DECISION[d as keyof typeof REVIEW_DECISION] ?? null,
		reviews: parseReviews(raw.reviews ?? [], MAX_REVIEWS, true),
		files: filesRes.files,
		truncated:
			filesRes.more || Number(raw.changedFiles ?? 0) > filesRes.files.length,
		threads,
		threadsTruncated:
			threadsRes.more ||
			!threadsRes.ok ||
			threads.some((t) => (t.moreComments ?? 0) > 0),
		...(!threadsRes.ok
			? { message: `Couldn't read review threads: ${threadsRes.message}` }
			: !filesRes.ok
				? { message: "Couldn't read the PR's files." }
				: {}),
	};
	if (head && filesRes.ok) {
		const pk = `${key}\0${head}`;
		patchCache.delete(pk);
		patchCache.set(pk, filesRes.patches);
		while (patchCache.size > PATCH_SETS)
			patchCache.delete(patchCache.keys().next().value!);
	}
	reviewCache.set(key, { at: Date.now(), review });
	return { agent, ...review };
}

async function readFiles(at: PrLocated, number: number) {
	const files: GitReviewFile[] = [];
	const patches: Patches = new Map();
	for (let page = 1; page <= FILE_PAGES; page++) {
		const r = await gh(at.cwd, [
			"api",
			"-X",
			"GET",
			`repos/${at.repos.base}/pulls/${number}/files`,
			"-f",
			`per_page=${PAGE}`,
			"-f",
			`page=${page}`,
		]);
		const list = ghJson<RawFile[]>(r);
		if (!Array.isArray(list)) return { ok: false, files, patches, more: false };
		for (const raw of list) {
			const f = fileOf(raw);
			if (!f) continue;
			files.push(f.file);
			patches.set(f.file.path, { patch: f.patch, tooLarge: f.file.tooLarge });
		}
		if (list.length < PAGE) return { ok: true, files, patches, more: false };
	}
	return { ok: true, files, patches, more: true };
}

export async function prReviewFile(
	agent: string,
	cwd: string | null,
	path: string,
): Promise<GitReviewPatch> {
	const at = await locatePr(cwd);
	if (!at) fail("not_found", "this branch has no PR");
	const key = keyOf(at);
	let r = reviewCache.get(key)?.review;
	let set = r?.head ? patchCache.get(`${key}\0${r.head}`) : undefined;
	if (!set) {
		r = await prReview(agent, cwd, true);
		set = r.head ? patchCache.get(`${key}\0${r.head}`) : undefined;
	}
	const file = r?.files.find((f) => f.path === path);
	if (!file || !set) fail("not_found", "the PR has no such file");
	const p = set.get(path);
	return {
		agent,
		path,
		patch: p?.patch ?? null,
		binary: file.binary,
		tooLarge: file.tooLarge,
	};
}

// ------------------------------------------------------------------ writes

function refuse(message: string): never {
	fail("git_refused", message);
}

function failed(r: Extract<GitResult, { ok: false }>, what: string): never {
	const reason = ghReason(r);
	if (reason === "gh_missing")
		refuse("gh is not installed on the agent's machine.");
	if (reason === "gh_logged_out")
		refuse("gh is not logged in on the agent's machine. Run gh auth login.");
	fail("git_failed", (r.message || `${what} failed`).slice(0, 500));
}

/** The branch's PR now: it must still be the one the operator reviewed. */
async function current(
	cwd: string | null,
	number: number,
): Promise<PrLocated & { head: string | null }> {
	const at = await locatePr(cwd);
	if (!at) refuse("This branch has no PR on GitHub.");
	const r = await gh(at.cwd, [
		"pr",
		"view",
		at.repos.headRef,
		"--repo",
		at.repos.base,
		"--json",
		"number,headRefOid,state",
	]);
	if (!r.ok) {
		if (ghFailure(r) === "none") refuse("This branch has no PR any more.");
		failed(r, "gh pr view");
	}
	const pr = ghJson<{ number?: number; headRefOid?: string }>(r);
	if (!pr) fail("git_failed", "gh sent something unreadable");
	if (Number(pr.number) !== number) {
		// The reload that follows must read the PR as it is now.
		forgetReview(at.root);
		refuse("The branch's PR changed. Reload and try again.");
	}
	return { ...at, head: pr.headRefOid ?? null };
}

/** A thread id names a thread of this PR (not one elsewhere the account sees). */
async function ownThread(at: PrLocated, number: number, thread: string) {
	const r = await gh(
		at.cwd,
		graphqlArgs(
			"query($id:ID!){node(id:$id){... on PullRequestReviewThread{pullRequest{number repository{nameWithOwner}}}}}",
			["-f", `id=${thread}`],
		),
	);
	if (!r.ok) failed(r, "gh api graphql");
	const pr = ghJson<{
		data?: {
			node?: {
				pullRequest?: {
					number?: number;
					repository?: { nameWithOwner?: string };
				};
			} | null;
		};
	}>(r)?.data?.node?.pullRequest;
	if (
		!pr ||
		Number(pr.number) !== number ||
		String(pr.repository?.nameWithOwner ?? "").toLowerCase() !==
			at.repos.base.toLowerCase()
	)
		refuse("That thread is not on this PR.");
}

async function ghWrite(at: PrLocated, args: string[], what: string) {
	const r = await gh(at.cwd, args, true);
	if (!r.ok) failed(r, what);
	forgetReview(at.root);
}

export async function addComment(
	cwd: string | null,
	p: GitCommentParams,
): Promise<{ ok: true }> {
	const at = await current(cwd, p.number);
	if (at.head !== p.head) {
		forgetReview(at.root);
		refuse("The PR has new commits. Reload to comment on the latest code.");
	}
	await ghWrite(
		at,
		[
			"api",
			"-X",
			"POST",
			`repos/${at.repos.base}/pulls/${p.number}/comments`,
			"-f",
			`body=${p.body}`,
			"-f",
			`commit_id=${p.head}`,
			"-f",
			`path=${p.path}`,
			"-F",
			`line=${p.line}`,
			"-f",
			`side=${p.side}`,
		],
		"gh api",
	);
	return { ok: true };
}

export async function replyThread(
	cwd: string | null,
	p: GitReplyParams,
): Promise<{ ok: true }> {
	const at = await current(cwd, p.number);
	await ownThread(at, p.number, p.thread);
	await ghWrite(
		at,
		graphqlArgs(
			"mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id}}}",
			["-f", `thread=${p.thread}`, "-f", `body=${p.body}`],
		),
		"gh api graphql",
	);
	return { ok: true };
}

export async function resolveThread(
	cwd: string | null,
	p: GitResolveParams,
): Promise<{ ok: true; resolved: boolean }> {
	const at = await current(cwd, p.number);
	await ownThread(at, p.number, p.thread);
	const m = p.resolved ? "resolveReviewThread" : "unresolveReviewThread";
	await ghWrite(
		at,
		graphqlArgs(
			`mutation($thread:ID!){${m}(input:{threadId:$thread}){thread{id isResolved}}}`,
			["-f", `thread=${p.thread}`],
		),
		"gh api graphql",
	);
	return { ok: true, resolved: p.resolved };
}

const REVIEW_EVENT: Record<GitReviewParams["event"], string> = {
	comment: "COMMENT",
	approve: "APPROVE",
	request_changes: "REQUEST_CHANGES",
};

export async function submitReview(
	cwd: string | null,
	p: GitReviewParams,
): Promise<{ ok: true }> {
	const at = await current(cwd, p.number);
	if (at.head !== p.head) {
		forgetReview(at.root);
		refuse("The PR has new commits. Review the latest code before submitting.");
	}
	await ghWrite(
		at,
		[
			"api",
			"-X",
			"POST",
			`repos/${at.repos.base}/pulls/${p.number}/reviews`,
			"-f",
			`commit_id=${p.head}`,
			"-f",
			`event=${REVIEW_EVENT[p.event]}`,
			"-f",
			`body=${p.body}`,
		],
		"gh api",
	);
	return { ok: true };
}
