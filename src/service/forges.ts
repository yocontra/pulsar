import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { execText } from "../exec.ts";
import { GH_TIMEOUT_MS } from "../git-actions.ts";
import { runGh, runGit, runGlab } from "../git-write.ts";
import type {
	ForgeIssueItem,
	ForgeProvider,
	ForgesStatus,
	IssueDetails,
	IssueInfo,
} from "../http/wire.ts";
import { excerpt, issueRepo } from "../issues.ts";
import { stateDir } from "../paths.ts";
import { fail } from "../rpc.ts";
import { writeFileAtomic } from "../util.ts";
import { defined, isRecord, safeJsonParse } from "./util.ts";

interface StoredForgesConfig {
	linear?: { apiKey?: string };
	jira?: { baseUrl?: string; email?: string; apiToken?: string };
}

type ForgeReadResult = Pick<
	IssueDetails,
	"provider" | "key" | "number" | "issue" | "reason" | "message"
>;

const forgesPath = () => join(stateDir(), "forges.json");
const trimSlash = (s: string) => s.trim().replace(/\/+$/, "");
const httpsUrl = (u: unknown): string | null =>
	typeof u === "string" && /^https:\/\/[^\s]+$/i.test(u) ? u : null;

const forgeErr = (
	provider: ForgeProvider,
	key: string,
	number: number | null,
	reason: NonNullable<IssueDetails["reason"]>,
	message: string,
): ForgeReadResult => ({ provider, key, number, issue: null, reason, message });

const forgeIssue = (
	provider: ForgeProvider,
	key: string,
	number: number | null,
	issue: Omit<IssueInfo, "provider" | "key" | "number">,
): ForgeReadResult => ({
	provider,
	key,
	number,
	issue: { provider, key, number: number ?? 0, ...issue },
});

const isClosedState = (v: unknown) =>
	String(v ?? "").toLowerCase() === "closed";

const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");

async function readStoredForges(): Promise<StoredForgesConfig> {
	const rec = await readFile(forgesPath(), "utf8")
		.then((s) => safeJsonParse(s))
		.catch(() => null);
	if (!isRecord(rec)) return {};
	const out: StoredForgesConfig = {};
	const apiKey = isRecord(rec.linear) ? trimStr(rec.linear.apiKey) : "";
	if (apiKey) out.linear = { apiKey };
	if (isRecord(rec.jira)) {
		const baseUrl = trimSlash(trimStr(rec.jira.baseUrl));
		const email = trimStr(rec.jira.email);
		const apiToken = trimStr(rec.jira.apiToken);
		if (baseUrl || email || apiToken) {
			out.jira = defined({
				baseUrl: baseUrl || undefined,
				email: email || undefined,
				apiToken: apiToken || undefined,
			});
		}
	}
	return out;
}

async function resolveLinearKey(): Promise<{
	apiKey: string | null;
	source: "env" | "file" | "none";
}> {
	const env = process.env.LINEAR_API_KEY?.trim() || "";
	if (env) return { apiKey: env, source: "env" };
	const key = (await readStoredForges()).linear?.apiKey?.trim() || "";
	return key
		? { apiKey: key, source: "file" }
		: { apiKey: null, source: "none" };
}

async function resolveJiraConfig(): Promise<{
	configured: boolean;
	baseUrl: string | null;
	email: string | null;
	apiToken: string | null;
	source: "env" | "file" | "none";
}> {
	const envUrl = trimSlash(process.env.JIRA_BASE_URL ?? "");
	const envEmail = process.env.JIRA_EMAIL?.trim() || "";
	const envToken = process.env.JIRA_API_TOKEN?.trim() || "";
	if (envUrl && envEmail && envToken)
		return {
			configured: true,
			baseUrl: envUrl,
			email: envEmail,
			apiToken: envToken,
			source: "env",
		};
	const j = (await readStoredForges()).jira;
	const baseUrl = j?.baseUrl ? trimSlash(j.baseUrl) : null;
	const email = j?.email?.trim() || null;
	const apiToken = j?.apiToken?.trim() || null;
	const configured = Boolean(baseUrl && email && apiToken);
	return {
		configured,
		baseUrl,
		email,
		apiToken,
		source: configured ? "file" : "none",
	};
}

let cliStatusCache: {
	at: number;
	gh: { installed: boolean; loggedIn: boolean };
	glab: { installed: boolean; loggedIn: boolean };
} | null = null;
const CLI_STATUS_TTL_MS = 60_000;

async function probeCli(
	cmd: "gh" | "glab",
): Promise<{ installed: boolean; loggedIn: boolean }> {
	if ((await execText(cmd, ["auth", "status"], { timeoutMs: 3000 })) !== null)
		return { installed: true, loggedIn: true };
	return {
		installed:
			(await execText(cmd, ["--version"], { timeoutMs: 3000 })) !== null,
		loggedIn: false,
	};
}

export async function getForgesStatus(opts?: {
	probe?: boolean;
}): Promise<ForgesStatus> {
	const [linear, jira] = await Promise.all([
		resolveLinearKey(),
		resolveJiraConfig(),
	]);
	let cli = cliStatusCache;
	if (!cli || Date.now() - cli.at > CLI_STATUS_TTL_MS) {
		if (opts?.probe === false) {
			cli = {
				at: Date.now(),
				gh: { installed: false, loggedIn: false },
				glab: { installed: false, loggedIn: false },
			};
		} else {
			const [gh, glab] = await Promise.all([probeCli("gh"), probeCli("glab")]);
			cli = { at: Date.now(), gh, glab };
			cliStatusCache = cli;
		}
	}
	return {
		gh: cli.gh,
		glab: cli.glab,
		linear: { configured: Boolean(linear.apiKey), source: linear.source },
		jira: {
			configured: jira.configured,
			baseUrl: jira.baseUrl,
			email: jira.email,
			source: jira.source,
		},
	};
}

export interface SaveForgesInput {
	linearApiKey?: string | null;
	jiraBaseUrl?: string | null;
	jiraEmail?: string | null;
	jiraApiToken?: string | null;
}

const nextStr = (
	val: string | null | undefined,
	prev: string | undefined,
	norm = (s: string) => s.trim(),
) => (val === null ? "" : val !== undefined ? norm(val) : (prev ?? ""));

export async function saveForgesConfig(
	input: SaveForgesInput,
): Promise<ForgesStatus> {
	const path = forgesPath();
	const prev = await readStoredForges();
	const next: StoredForgesConfig = { ...prev };

	if (input.linearApiKey === null) delete next.linear;
	else if (typeof input.linearApiKey === "string") {
		const k = input.linearApiKey.trim();
		if (k) next.linear = { apiKey: k };
		else delete next.linear;
	}

	if (
		input.jiraBaseUrl !== undefined ||
		input.jiraEmail !== undefined ||
		input.jiraApiToken !== undefined
	) {
		const baseUrl = nextStr(input.jiraBaseUrl, prev.jira?.baseUrl, trimSlash);
		if (baseUrl && !/^https:\/\/[^\s/]+/i.test(baseUrl))
			fail("bad_request", "jiraBaseUrl: expected https URL");
		const email = nextStr(input.jiraEmail, prev.jira?.email);
		const apiToken = nextStr(input.jiraApiToken, prev.jira?.apiToken);
		if (baseUrl || email || apiToken) {
			next.jira = defined({
				baseUrl: baseUrl || undefined,
				email: email || undefined,
				apiToken: apiToken || undefined,
			});
		} else {
			delete next.jira;
		}
	}

	if (!next.linear && !next.jira) await unlink(path).catch(() => {});
	else
		await writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, {
			mode: 0o600,
			dirMode: 0o700,
		});
	return getForgesStatus();
}

export function gitlabSlug(url: string | null): string | null {
	if (!url) return null;
	const trimmed = url.trim();
	if (!/gitlab/i.test(trimmed)) return null;
	let raw = "";
	if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
		try {
			raw = new URL(trimmed).pathname;
		} catch {
			return null;
		}
	} else {
		const scp = /^[^@\s:]+@[^:\s]+:(.+)$/.exec(trimmed);
		if (!scp) return null;
		raw = scp[1]!;
	}
	const slug = raw
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.toLowerCase();
	return slug.includes("/") ? slug : null;
}

const TRACKER_KEY_STOPWORDS = new Set([
	"UTF",
	"SHA",
	"MD5",
	"HTTP",
	"HTTPS",
	"RFC",
	"ISO",
	"PR",
	"MR",
	"GH",
	"CI",
	"CD",
	"PRJ",
]);

function extractTrackerKey(text: string | null | undefined, re: RegExp) {
	if (!text) return null;
	const m = re.exec(text);
	if (!m) return null;
	const key = m[1]!;
	return TRACKER_KEY_STOPWORDS.has(key.split("-")[0]!) ? null : key;
}

export const externalKeyFromBranch = (branch: string | null | undefined) =>
	branch && branch.length <= 250
		? extractTrackerKey(
				branch,
				/(?:^|[/_-])([A-Z][A-Z0-9]{1,7}-\d{1,6})(?=$|[/_.-])/,
			)
		: null;

export const externalKeyFromText = (text: string | null | undefined) =>
	extractTrackerKey(
		text?.slice(0, 20_000),
		/(?:^|[\s([,;:])([A-Z][A-Z0-9]{1,7}-\d{1,6})\b/,
	);

export function toBranchSuggestion(
	keyOrNum: string | number,
	title: string,
): string {
	const prefix =
		typeof keyOrNum === "number"
			? `gh-${keyOrNum}`
			: String(keyOrNum)
					.toLowerCase()
					.replace(/[^a-z0-9-]+/g, "-");
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return slug ? `feat/${prefix}-${slug}` : `feat/${prefix}`;
}

async function readGitLabSlug(cwd: string): Promise<string | null> {
	const r = await runGit(cwd, ["remote", "get-url", "origin"], {
		mode: "read",
		timeoutMs: 3000,
	});
	return r.ok ? gitlabSlug(r.stdout) : null;
}

async function readGitLabIssue(
	cwd: string,
	n: number,
): Promise<ForgeReadResult> {
	const r = await runGlab(
		cwd,
		["issue", "view", String(n), "--output", "json"],
		{ mode: "read", timeoutMs: GH_TIMEOUT_MS },
	);
	if (!r.ok)
		return forgeErr(
			"gitlab",
			`#${n}`,
			n,
			r.code === "spawn" ? "gh_missing" : "gh_error",
			r.code === "spawn"
				? "glab is not installed on the agent's machine."
				: r.message.slice(0, 300),
		);
	try {
		const raw = JSON.parse(r.stdout) as Record<string, unknown>;
		const { body, truncated } = excerpt(
			typeof raw.description === "string" ? raw.description : "",
		);
		const iid = Number(raw.iid ?? n);
		const author = raw.author as { username?: unknown } | undefined;
		return forgeIssue("gitlab", `#${iid}`, iid, {
			title: String(raw.title ?? ""),
			state: isClosedState(raw.state) ? "closed" : "open",
			stateReason: null,
			url: httpsUrl(raw.web_url),
			labels: (Array.isArray(raw.labels) ? raw.labels : [])
				.map((l) => ({
					name:
						typeof l === "string"
							? l
							: String((l as { title?: unknown })?.title ?? ""),
					color: null,
				}))
				.filter((l) => l.name),
			assignees: (Array.isArray(raw.assignees) ? raw.assignees : [])
				.map((a) => String((a as { username?: unknown })?.username ?? ""))
				.filter(Boolean),
			author: typeof author?.username === "string" ? author.username : null,
			body,
			truncated,
			updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
		});
	} catch {
		return forgeErr(
			"gitlab",
			`#${n}`,
			n,
			"gh_error",
			"Unreadable reply from glab.",
		);
	}
}

function issueState(raw: unknown) {
	return isClosedState(raw) ? "closed" : "open";
}

async function forgeFetch<T>(
	fetchImpl: typeof fetch,
	url: string,
	init: RequestInit,
): Promise<{ ok: true; data: T } | { ok: false; status: number }> {
	const res = await fetchImpl(url, {
		...init,
		signal: AbortSignal.timeout(8000),
	});
	return res.ok
		? { ok: true, data: (await res.json()) as T }
		: { ok: false, status: res.status };
}

function linearGraphql<T>(
	apiKey: string,
	fetchImpl: typeof fetch,
	query: string,
	variables: Record<string, unknown>,
) {
	return forgeFetch<{ data?: T }>(fetchImpl, "https://api.linear.app/graphql", {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: apiKey },
		body: JSON.stringify({ query, variables }),
	}).then((r) =>
		r.ok ? { ok: true as const, data: (r.data.data ?? {}) as T } : r,
	);
}

function jiraFetch<T>(
	cfg: { baseUrl: string; email: string; apiToken: string },
	fetchImpl: typeof fetch,
	path: string,
) {
	const auth = Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString("base64");
	return forgeFetch<T>(fetchImpl, `${cfg.baseUrl}${path}`, {
		headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
	});
}

const apiErr = (
	provider: ForgeProvider,
	key: string,
	e: unknown,
	fallback: string,
) =>
	forgeErr(
		provider,
		key,
		null,
		"gh_error",
		e instanceof Error ? e.message : fallback,
	);

async function readLinearIssue(
	key: string,
	fetchImpl: typeof fetch,
): Promise<ForgeReadResult | null> {
	const { apiKey } = await resolveLinearKey();
	if (!apiKey) return null;
	const query = `query($id: String!) {
		issue(id: $id) {
			identifier title url updatedAt description
			state { name type }
			assignee { name displayName }
			creator { name displayName }
			labels { nodes { name color } }
		}
	}`;
	try {
		const res = await linearGraphql<{
			issue?: {
				identifier?: string;
				title?: string;
				url?: string;
				updatedAt?: string;
				description?: string;
				state?: { type?: string };
				assignee?: { name?: string; displayName?: string } | null;
				creator?: { name?: string; displayName?: string } | null;
				labels?: { nodes?: { name?: string; color?: string }[] };
			} | null;
		}>(apiKey, fetchImpl, query, { id: key });
		if (!res.ok)
			return forgeErr(
				"linear",
				key,
				null,
				res.status === 404 ? "not_found" : "gh_error",
				`Linear API returned HTTP ${res.status}.`,
			);
		const item = res.data.issue;
		if (!item)
			return forgeErr(
				"linear",
				key,
				null,
				"not_found",
				`${key} was not found in Linear.`,
			);
		const st = String(item.state?.type ?? "").toLowerCase();
		const closed = st === "completed" || st === "canceled";
		const { body, truncated } = excerpt(item.description ?? "");
		const who = (u?: { name?: string; displayName?: string } | null) =>
			u?.displayName || u?.name || null;
		const assignee = who(item.assignee);
		return forgeIssue("linear", item.identifier ?? key, null, {
			title: item.title ?? key,
			state: closed ? "closed" : "open",
			stateReason:
				st === "canceled" ? "not_planned" : closed ? "completed" : null,
			url: httpsUrl(item.url),
			labels: (item.labels?.nodes ?? []).slice(0, 20).map((l) => ({
				name: String(l.name ?? ""),
				color: l.color ? l.color.replace(/^#/, "").toLowerCase() : null,
			})),
			assignees: assignee ? [assignee] : [],
			author: who(item.creator),
			body,
			truncated,
			updatedAt: item.updatedAt ?? null,
		});
	} catch (e) {
		return apiErr("linear", key, e, "Linear request failed.");
	}
}

async function readJiraIssue(
	key: string,
	fetchImpl: typeof fetch,
): Promise<ForgeReadResult | null> {
	const cfg = await resolveJiraConfig();
	if (!cfg.configured || !cfg.baseUrl || !cfg.email || !cfg.apiToken)
		return null;
	try {
		const res = await jiraFetch<{
			key?: string;
			fields?: {
				summary?: string;
				status?: { statusCategory?: { key?: string } };
				labels?: string[];
				assignee?: { displayName?: string } | null;
				reporter?: { displayName?: string } | null;
				updated?: string;
				description?: unknown;
			};
		}>(
			{ baseUrl: cfg.baseUrl, email: cfg.email, apiToken: cfg.apiToken },
			fetchImpl,
			`/rest/api/3/issue/${encodeURIComponent(key)}`,
		);
		if (!res.ok)
			return forgeErr(
				"jira",
				key,
				null,
				res.status === 404 ? "not_found" : "gh_error",
				`Jira API returned HTTP ${res.status}.`,
			);
		const f = res.data.fields ?? {};
		const done = f.status?.statusCategory?.key === "done";
		const desc =
			typeof f.description === "string"
				? f.description
				: extractAdfText(f.description);
		const { body, truncated } = excerpt(desc);
		const k = res.data.key ?? key;
		return forgeIssue("jira", k, null, {
			title: f.summary ?? k,
			state: done ? "closed" : "open",
			stateReason: done ? "completed" : null,
			url: httpsUrl(`${cfg.baseUrl}/browse/${encodeURIComponent(k)}`),
			labels: (f.labels ?? [])
				.slice(0, 20)
				.map((name) => ({ name, color: null })),
			assignees: f.assignee?.displayName ? [f.assignee.displayName] : [],
			author: f.reporter?.displayName ?? null,
			body,
			truncated,
			updatedAt: f.updated ?? null,
		});
	} catch (e) {
		return apiErr("jira", key, e, "Jira request failed.");
	}
}

function extractAdfText(node: unknown): string {
	if (!node || typeof node !== "object") return "";
	const rec = node as { text?: unknown; content?: unknown };
	const parts: string[] = [];
	if (typeof rec.text === "string") parts.push(rec.text);
	if (Array.isArray(rec.content)) {
		for (const child of rec.content) {
			const s = extractAdfText(child);
			if (s) parts.push(s);
		}
	}
	return parts.join(Array.isArray(rec.content) ? "\n" : "");
}

export async function readForgeIssue(
	cwd: string | null,
	ref: { number?: number | null; key?: string | null },
	opts: { fetchImpl?: typeof fetch } = {},
): Promise<ForgeReadResult | null> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	if (ref.key) {
		const lin = await readLinearIssue(ref.key, fetchImpl);
		if (lin && (lin.issue || lin.reason !== "not_found")) return lin;
		const jira = await readJiraIssue(ref.key, fetchImpl);
		if (jira) return jira;
		if (lin) return lin;
		return forgeErr(
			"linear",
			ref.key,
			null,
			"no_github",
			`Configure Linear or Jira in Settings to view ${ref.key}.`,
		);
	}
	if (ref.number && cwd) {
		if (await readGitLabSlug(cwd)) return readGitLabIssue(cwd, ref.number);
	}
	return null;
}

export async function listForgeIssues(opts: {
	cwd?: string | null;
	provider?: ForgeProvider | "all";
	query?: string;
	limit?: number;
	fetchImpl?: typeof fetch;
}): Promise<{ items: ForgeIssueItem[]; providers: ForgesStatus }> {
	const want = opts.provider ?? "all";
	const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
	const fetchImpl = opts.fetchImpl ?? fetch;
	const cwd = opts.cwd ?? process.cwd();
	const providers = await getForgesStatus({ probe: true });
	const items: ForgeIssueItem[] = [];
	const q = (opts.query ?? "").trim();
	const pushItem = (
		provider: ForgeProvider,
		id: string,
		key: string,
		title: string,
		extra: Partial<ForgeIssueItem> & { branchKey?: string | number },
	) => {
		items.push({
			id,
			provider,
			key,
			title,
			state: extra.state ?? "open",
			url: extra.url ?? null,
			labels: extra.labels ?? [],
			branchSuggestion: toBranchSuggestion(extra.branchKey ?? key, title),
			...defined({ number: extra.number, project: extra.project }),
		});
	};
	const collectors: Array<[ForgeProvider, () => Promise<void>]> = [
		[
			"github",
			async () => {
				const repo = cwd ? await issueRepo(cwd).catch(() => null) : null;
				if (!repo || !providers.gh.installed) return;
				const r = await runGh(
					cwd,
					[
						"issue",
						"list",
						"--repo",
						repo,
						"--state",
						"open",
						"--limit",
						String(limit),
						"--json",
						"number,title,state,url,labels",
						...(q ? ["--search", q] : []),
					],
					{ mode: "read", timeoutMs: 8000 },
				);
				if (!r.ok) return;
				for (const row of safeJsonParse<
					{
						number: number;
						title: string;
						state: string;
						url?: string;
						labels?: { name?: string }[];
					}[]
				>(r.stdout) ?? [])
					pushItem(
						"github",
						`github:${repo}#${row.number}`,
						`#${row.number}`,
						row.title,
						{
							number: row.number,
							branchKey: row.number,
							state: issueState(row.state),
							url: httpsUrl(row.url),
							labels: (row.labels ?? [])
								.map((l) => String(l.name ?? ""))
								.filter(Boolean),
							project: repo,
						},
					);
			},
		],
		[
			"gitlab",
			async () => {
				const slug = cwd ? await readGitLabSlug(cwd).catch(() => null) : null;
				if (!slug || !providers.glab.installed) return;
				const args = [
					"issue",
					"list",
					"--output",
					"json",
					"--per-page",
					String(limit),
					...(q ? ["--search", q] : []),
				];
				const r = await runGlab(cwd, args, { mode: "read", timeoutMs: 8000 });
				if (!r.ok) return;
				for (const row of safeJsonParse<
					{
						iid: number;
						title: string;
						state?: string;
						web_url?: string;
						labels?: string[];
					}[]
				>(r.stdout) ?? [])
					pushItem(
						"gitlab",
						`gitlab:${slug}#${row.iid}`,
						`!#${row.iid}`,
						row.title,
						{
							number: row.iid,
							branchKey: `gl-${row.iid}`,
							state: issueState(row.state),
							url: httpsUrl(row.web_url),
							labels: Array.isArray(row.labels) ? row.labels.map(String) : [],
							project: slug,
						},
					);
			},
		],
		[
			"linear",
			async () => {
				const { apiKey } = await resolveLinearKey();
				if (!apiKey) return;
				const gql = `query($first: Int!, $filter: IssueFilter) {
					issues(first: $first, filter: $filter, orderBy: updatedAt) {
						nodes { identifier title url state { type } labels { nodes { name } } team { key } }
					}
				}`;
				const filter: Record<string, unknown> = {
					state: { type: { nin: ["completed", "canceled"] } },
					...(q ? { title: { containsIgnoreCase: q } } : {}),
				};
				const res = await linearGraphql<{
					issues?: {
						nodes?: {
							identifier: string;
							title: string;
							url?: string;
							labels?: { nodes?: { name?: string }[] };
							team?: { key?: string };
						}[];
					};
				}>(apiKey, fetchImpl, gql, { first: limit, filter }).catch(() => null);
				if (!res?.ok) return;
				for (const node of res.data.issues?.nodes ?? [])
					pushItem(
						"linear",
						`linear:${node.identifier}`,
						node.identifier,
						node.title,
						{
							url: httpsUrl(node.url),
							labels: (node.labels?.nodes ?? [])
								.map((l) => String(l.name ?? ""))
								.filter(Boolean),
							project: node.team?.key,
						},
					);
			},
		],
		[
			"jira",
			async () => {
				const cfg = await resolveJiraConfig();
				if (!cfg.configured || !cfg.baseUrl || !cfg.email || !cfg.apiToken)
					return;
				const jql = q
					? `statusCategory != Done AND summary ~ "${q.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" ORDER BY updated DESC`
					: "statusCategory != Done ORDER BY updated DESC";
				const res = await jiraFetch<{
					issues?: {
						key: string;
						fields?: {
							summary?: string;
							labels?: string[];
							project?: { key?: string };
						};
					}[];
				}>(
					{ baseUrl: cfg.baseUrl, email: cfg.email, apiToken: cfg.apiToken },
					fetchImpl,
					`/rest/api/3/search/jql?${new URLSearchParams({
						jql,
						maxResults: String(limit),
						fields: "summary,status,labels,project",
					})}`,
				).catch(() => null);
				if (!res?.ok) return;
				for (const row of res.data.issues ?? [])
					pushItem(
						"jira",
						`jira:${row.key}`,
						row.key,
						row.fields?.summary ?? row.key,
						{
							url: httpsUrl(
								`${cfg.baseUrl}/browse/${encodeURIComponent(row.key)}`,
							),
							labels: (row.fields?.labels ?? []).map(String),
							project: row.fields?.project?.key,
						},
					);
			},
		],
	];

	await Promise.all(
		collectors
			.filter(([p]) => want === "all" || want === p)
			.map(([, fn]) => fn()),
	);
	return { items: items.slice(0, limit), providers };
}
