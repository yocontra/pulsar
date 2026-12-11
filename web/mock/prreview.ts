import type * as W from "../../src/http/wire.ts";
import type { MockAgent } from "./data.ts";
import { GitMockError, gitPrDetails } from "./git.ts";

interface MockReview {
	head: string;
	body: string;
	ownPr: boolean;
	threadsTruncated?: boolean;
	failFile?: string;
	files: W.GitReviewFile[];
	patches: Record<string, string | null>;
	threads: W.GitReviewThread[];
	fail?: { op: string; message: string };
	ids: number;
}
const state = new Map<string, MockReview>();
const HEAD = "4f2a9c1e0b7d6a5c3e2f1a0b9c8d7e6f5a4b3c2d";
const REFRESH = `@@ -36,11 +36,14 @@ export async function refresh(session: Session) {
   if (!session.refreshToken) {
     throw new AuthError("no refresh token");
   }
-  const res = await fetch(TOKEN_URL, {
-    method: "POST",
-    body: form(session.refreshToken),
-  });
+  return lock.run(async () => {
+    const res = await fetch(TOKEN_URL, {
+      method: "POST",
+      body: form(session.refreshToken),
+    });
+    if (!res.ok) throw new AuthError(\`refresh failed: \${res.status}\`);
+    return save(session, await res.json());
+  });
-  return save(session, await res.json());
 }

 export function form(token: string) {`;
const TEST = `@@ -0,0 +1,12 @@
+import { expect, test } from "bun:test";
+import { refresh } from "../src/auth/refresh.ts";
+
+test("two refreshes at once share one request", async () => {
+  let calls = 0;
+  globalThis.fetch = async () => {
+    calls++;
+    return new Response(JSON.stringify({ token: "t" }));
+  };
+  await Promise.all([refresh(s()), refresh(s())]);
+  expect(calls).toBe(1);
+});`;

const rf = (
	path: string,
	status: W.GitReviewFile["status"],
	added = 0,
	removed = 0,
	oldPath: string | null = null,
): W.GitReviewFile => ({
	path,
	oldPath,
	status,
	added,
	removed,
	binary: false,
	tooLarge: false,
});
const rt = (
	id: string,
	path: string,
	line: number | null,
	originalLine: number,
	comments: W.GitReviewThread["comments"],
	opts: Partial<Pick<W.GitReviewThread, "outdated" | "resolved">> = {},
): W.GitReviewThread => ({
	id,
	path,
	line,
	startLine: null,
	originalLine,
	side: "RIGHT",
	outdated: opts.outdated ?? false,
	resolved: opts.resolved ?? false,
	canResolve: true,
	canReply: true,
	comments,
});

function seed(a: MockAgent): MockReview {
	if (a.name !== "apparish-auth") {
		return {
			head: HEAD,
			body: "Work in progress.",
			ownPr: true,
			files: [rf("README.md", "modified", 1, 0)],
			patches: { "README.md": "@@ -1,2 +1,3 @@\n # App\n+More docs.\n Usage" },
			threads: [],
			ids: 1000,
		};
	}
	const repo = a.repoUrl ?? "https://github.com/acme/app";
	return {
		head: HEAD,
		body: "Two refreshes that start together raced and one lost its token.\n\nThis puts the refresh behind the session lock and adds a test.",
		ownPr: true,
		files: [
			rf("src/auth/refresh.ts", "modified", 8, 5),
			rf("test/refresh.test.ts", "added", 12, 0),
			rf("docs/flow.png", "added"),
			rf("src/auth/lock.ts", "renamed", 0, 0, "src/auth/mutex.ts"),
		],
		patches: {
			"src/auth/refresh.ts": REFRESH,
			"test/refresh.test.ts": TEST,
			"docs/flow.png": null,
			"src/auth/lock.ts": null,
		},
		threads: [
			rt("PRRT_mock_open", "src/auth/refresh.ts", 39, 39, [
				{
					id: 1,
					author: "reviewer",
					body: "Use the mutex here too.",
					at: "2026-11-19T10:01:00Z",
					url: `${repo}/pull/1402#discussion_r1`,
				},
			]),
			rt(
				"PRRT_mock_done",
				"test/refresh.test.ts",
				11,
				11,
				[
					{
						id: 2,
						author: "reviewer",
						body: "Assert the token too.",
						at: "2026-11-19T10:02:00Z",
						url: null,
					},
					{
						id: 3,
						author: "apparish",
						body: "Done in the next commit.",
						at: "2026-11-19T11:00:00Z",
						url: null,
					},
				],
				{ resolved: true },
			),
			rt(
				"PRRT_mock_far",
				"src/auth/refresh.ts",
				80,
				80,
				[
					{
						id: 5,
						author: "reviewer",
						body: "Same pattern in logout().",
						at: "2026-11-18T09:30:00Z",
						url: null,
					},
				],
				{ resolved: true },
			),
			rt(
				"PRRT_mock_old",
				"src/auth/refresh.ts",
				null,
				30,
				[
					{
						id: 4,
						author: "reviewer",
						body: "Typo in the error text.",
						at: "2026-11-18T09:00:00Z",
						url: null,
					},
				],
				{ outdated: true },
			),
		],
		ids: 1000,
	};
}

function reviewOf(a: MockAgent) {
	let r = state.get(a.id);
	if (!r) {
		r = seed(a);
		state.set(a.id, r);
	}
	return r;
}
export const resetPrReview = () => state.clear();

export function prReview(a: MockAgent): W.GitPrReview {
	const d = gitPrDetails(a);
	const base = {
		agent: a.id,
		pr: d.pr,
		...(d.reason ? { reason: d.reason } : {}),
		checks: d.checks,
		review: d.review,
		reviews: d.comments.filter((c) => c.path === null),
		truncated: false,
		threadsTruncated: false,
	};
	if (!d.pr)
		return {
			...base,
			head: null,
			body: "",
			author: null,
			ownPr: false,
			files: [],
			threads: [],
		};
	const r = reviewOf(a);
	return {
		...base,
		head: r.head,
		body: r.body,
		author: r.ownPr ? "operator" : "apparish",
		ownPr: r.ownPr,
		files: r.files,
		threads: r.threads,
		threadsTruncated: !!r.threadsTruncated,
	};
}

export function prReviewFile(a: MockAgent, path: string): W.GitReviewPatch {
	const r = reviewOf(a);
	const f = r.files.find((x) => x.path === path);
	if (!gitPrDetails(a).pr || !f)
		throw new GitMockError(404, "not_found", "the PR has no such file");
	if (r.failFile === path)
		throw new GitMockError(503, "unreachable", "GitHub didn't answer");
	return {
		agent: a.id,
		path,
		patch: r.patches[path] ?? null,
		binary: f.binary,
		tooLarge: f.tooLarge,
	};
}

const refuse = (m: string) => new GitMockError(409, "git_refused", m);
const bad = (m: string) => new GitMockError(400, "bad_request", m);
const text = (v: unknown, required = true) => {
	if (typeof v !== "string" || (required && !v.trim()))
		throw bad("body: write something");
	return v;
};
const now = () => new Date().toISOString();

export function prReviewAct(
	a: MockAgent,
	op: string,
	p: Record<string, unknown>,
): unknown {
	const pr = gitPrDetails(a).pr;
	if (!pr) throw refuse("This branch has no PR any more.");
	if (p.number !== pr.number)
		throw refuse("The branch's PR changed. Reload and try again.");
	const r = reviewOf(a);
	if (r.fail?.op === op) {
		const m = r.fail.message;
		delete r.fail;
		throw new GitMockError(409, "git_failed", m);
	}
	const thread = (id: unknown) => {
		const t = r.threads.find((x) => x.id === id);
		if (!t) throw refuse("That thread is not on this PR.");
		return t;
	};
	if (op === "comment") {
		const body = text(p.body);
		if (p.head !== r.head)
			throw refuse(
				"The PR has new commits. Reload to comment on the latest code.",
			);
		if (!r.files.some((f) => f.path === p.path))
			throw bad("path: not in this PR");
		if (!Number.isInteger(p.line) || (p.line as number) < 1)
			throw bad("line: expected a positive whole number");
		if (p.side !== "LEFT" && p.side !== "RIGHT") throw bad("side");
		r.threads.push(
			rt(
				`PRRT_mock_${r.ids++}`,
				String(p.path),
				p.line as number,
				p.line as number,
				[{ id: r.ids++, author: "operator", body, at: now(), url: null }],
			),
		);
		return { ok: true };
	}
	if (op === "reply") {
		thread(p.thread).comments.push({
			id: r.ids++,
			author: "operator",
			body: text(p.body),
			at: now(),
			url: null,
		});
		return { ok: true };
	}
	if (op === "resolve") {
		if (typeof p.resolved !== "boolean") throw bad("resolved");
		thread(p.thread).resolved = p.resolved;
		return { ok: true, resolved: p.resolved };
	}
	if (op === "review") {
		if (p.head !== r.head)
			throw refuse(
				"The PR has new commits. Review the latest code before submitting.",
			);
		const event = p.event;
		if (
			event !== "comment" &&
			event !== "approve" &&
			event !== "request_changes"
		)
			throw bad("event");
		const body = text(p.body, event !== "approve");
		if (r.ownPr && event !== "comment")
			throw new GitMockError(
				409,
				"git_failed",
				`GraphQL: Can not ${event === "approve" ? "approve" : "request changes on"} your own pull request (addPullRequestReview)`,
			);
		gitPrDetails(a).comments.push({
			author: "operator",
			body,
			path: null,
			line: null,
			url: null,
			at: now(),
			verdict:
				event === "approve"
					? "approved"
					: event === "request_changes"
						? "changes_requested"
						: "commented",
		});
		return { ok: true };
	}
	throw bad(`unknown op ${op}`);
}

export function prReviewControl(
	a: MockAgent,
	body: {
		set?: Partial<
			Pick<MockReview, "ownPr" | "head" | "threadsTruncated" | "failFile">
		>;
		fail?: MockReview["fail"];
	},
) {
	const r = reviewOf(a);
	if (body.set) Object.assign(r, body.set);
	if (body.fail) r.fail = body.fail;
	return { ok: true };
}
