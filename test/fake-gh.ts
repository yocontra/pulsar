import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpFolder } from "./git-repo.ts";

export interface FakeGhState {
	mode?: "ok" | "logged_out" | "bad_token";
	prs: Record<string, Record<string, unknown>>;
	comments?: Record<string, unknown>[];
	createError?: string;
	next?: number;
	issues?: Record<string, Record<string, unknown>>;
	files?: Record<string, unknown>[];
	threads?: Record<string, unknown>[];
	viewerDidAuthor?: boolean;
	threadPrs?: Record<string, { number: number; repo: string }>;
	posted?: Record<string, string>[];
	submitted?: { number: string; commit: string; event: string; body: string }[];
	writeError?: string;
}

const SCRIPT = `#!/usr/bin/env bun
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const dir = process.env.FAKE_GH_DIR;
const file = dir + "/state.json";
const st = JSON.parse(readFileSync(file, "utf8"));
const a = process.argv.slice(2);
appendFileSync(dir + "/calls.log", JSON.stringify(a) + "\\n");
const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
if (st.mode === "bad_token") {
	console.error("HTTP 401: Bad credentials (https://api.github.com/graphql)");
	process.exit(1);
}
if (st.mode === "logged_out") {
	console.error("To get started with GitHub CLI, please run:  gh auth login");
	process.exit(4);
}
if (a[0] === "pr" && a[1] === "view") {
	const pr = st.prs[a[2]];
	if (!pr) { console.error('no pull requests found for branch "' + a[2] + '"'); process.exit(1); }
	const out = {};
	for (const f of opt("--json").split(",")) out[f] = pr[f];
	console.log(JSON.stringify(out));
	process.exit(0);
}
if (a[0] === "pr" && a[1] === "create") {
	if (st.createError) { console.error(st.createError); process.exit(1); }
	const head = opt("--head");
	const n = st.next ?? 7;
	st.next = n + 1;
	st.prs[head] = {
		number: n,
		url: "https://github.com/" + opt("--repo") + "/pull/" + n,
		title: opt("--title") ?? "From the commits",
		state: "OPEN",
		isDraft: a.includes("--draft"),
		baseRefName: opt("--base"),
		headRefName: head,
		reviewDecision: "",
		statusCheckRollup: [],
		reviews: [],
	};
	writeFileSync(file, JSON.stringify(st));
	console.log("Creating pull request...");
	console.log(st.prs[head].url);
	process.exit(0);
}
if (a[0] === "issue" && a[1] === "view") {
	const issue = (st.issues ?? {})[a[2]];
	if (!issue) { console.error("GraphQL: Could not resolve to an issue or pull request with the number of " + a[2] + ". (repository.issue)"); process.exit(1); }
	const out = {};
	for (const f of opt("--json").split(",")) out[f] = issue[f];
	console.log(JSON.stringify(out));
	process.exit(0);
}
const save = () => writeFileSync(file, JSON.stringify(st));
const fields = () => { const o = {}; for (let i = 0; i < a.length; i++) if (a[i] === "-f" || a[i] === "-F") { const kv = a[i + 1]; const eq = kv.indexOf("="); o[kv.slice(0, eq)] = kv.slice(eq + 1); } return o; };
const writeFail = () => { if (st.writeError) { const m = st.writeError; delete st.writeError; save(); console.error(m); process.exit(1); } };
if (a[0] === "api" && a[1] === "graphql") {
	const f = fields();
	const q = f.query ?? "";
	if (q.startsWith("mutation")) {
		writeFail();
		const t = (st.threads ?? []).find((x) => x.id === f.thread);
		if (!t) { console.error("GraphQL: Could not resolve to a node with the global id of '" + f.thread + "'"); process.exit(1); }
		if (q.includes("unresolveReviewThread")) t.isResolved = false;
		else if (q.includes("resolveReviewThread")) t.isResolved = true;
		else if (q.includes("addPullRequestReviewThreadReply")) t.comments.nodes.push({ databaseId: 900 + t.comments.nodes.length, author: { login: "me" }, body: f.body, createdAt: "2026-11-21T10:00:00Z", url: "https://github.com/x/y/pull/1#r9" });
		save();
		console.log(JSON.stringify({ data: {} }));
		process.exit(0);
	}
	if (q.includes("node(id:")) {
		const pr = (st.threadPrs ?? {})[f.id];
		console.log(JSON.stringify({ data: { node: pr ? { pullRequest: { number: pr.number, repository: { nameWithOwner: pr.repo } } } : null } }));
		process.exit(0);
	}
	// Pages of 100 threads; the cursor is "c<index>".
	const all = st.threads ?? [];
	const from = f.after ? Number(f.after.slice(1)) : 0;
	const to = from + 100;
	console.log(JSON.stringify({ data: { repository: { pullRequest: { viewerDidAuthor: !!st.viewerDidAuthor, reviewThreads: { pageInfo: { hasNextPage: to < all.length, endCursor: "c" + to }, nodes: all.slice(from, to) } } } } }));
	process.exit(0);
}
if (a[0] === "api" && (a.find((x) => x.startsWith("repos/")) ?? "").endsWith("/files")) {
	const f = fields();
	const per = Number(f.per_page ?? 30), page = Number(f.page ?? 1);
	console.log(JSON.stringify((st.files ?? []).slice((page - 1) * per, page * per)));
	process.exit(0);
}
if (a[0] === "api" && a.includes("POST")) {
	writeFail();
	const f = fields();
	const endpoint = a.find((x) => x.startsWith("repos/")) ?? "";
	const match = /\\/pulls\\/(\\d+)\\/reviews$/.exec(endpoint);
	if (match) (st.submitted ??= []).push({ number: match[1], commit: f.commit_id, event: f.event, body: f.body });
	else (st.posted ??= []).push(f);
	save();
	console.log(JSON.stringify({ id: 1 }));
	process.exit(0);
}
if (a[0] === "api") {
	// Like GitHub: oldest first unless the caller asks for desc, one page at a time.
	const f = fields();
	const all = [...(st.comments ?? [])];
	if (f.sort && f.direction === "desc") all.reverse();
	console.log(JSON.stringify(all.slice(0, Number(f.per_page ?? 30))));
	process.exit(0);
}
console.error("fake gh: unknown command " + a.join(" "));
process.exit(2);
`;

export function fakeGh(initial: FakeGhState = { prs: {} }) {
	const dir = tmpFolder();
	const bin = join(dir, "gh");
	writeFileSync(bin, SCRIPT);
	chmodSync(bin, 0o755);
	const file = join(dir, "state.json");
	const set = (s: FakeGhState) => writeFileSync(file, JSON.stringify(s));
	set(initial);
	return {
		dir,
		set,
		state: () => JSON.parse(readFileSync(file, "utf8")) as FakeGhState,
		calls: (): string[][] => {
			const log = join(dir, "calls.log");
			return existsSync(log)
				? readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map((l) => JSON.parse(l) as string[])
				: [];
		},
	};
}
