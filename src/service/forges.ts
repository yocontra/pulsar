import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
import { RpcError } from "../rpc.ts";

/**
 * Multi-forge issue adapters (GitHub via `gh`, GitLab via `glab`, Linear
 * GraphQL, and Jira Cloud REST). Credentials live strictly in
 * `<stateDir()>/forges.json` (0600) or environment variables—never in any
 * project repository—and secrets are never returned over HTTP.
 */

interface StoredForgesConfig {
	linear?: { apiKey?: string };
	jira?: { baseUrl?: string; email?: string; apiToken?: string };
}

function forgesPath(): string {
	return join(stateDir(), "forges.json");
}

async function readStoredForges(): Promise<StoredForgesConfig> {
	try {
		const raw = await readFile(forgesPath(), "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const rec = parsed as Record<string, unknown>;
		const out: StoredForgesConfig = {};
		if (
			rec.linear &&
			typeof rec.linear === "object" &&
			!Array.isArray(rec.linear)
		) {
			const l = rec.linear as Record<string, unknown>;
			if (typeof l.apiKey === "string" && l.apiKey.trim())
				out.linear = { apiKey: l.apiKey.trim() };
		}
		if (rec.jira && typeof rec.jira === "object" && !Array.isArray(rec.jira)) {
			const j = rec.jira as Record<string, unknown>;
			const baseUrl =
				typeof j.baseUrl === "string"
					? j.baseUrl.trim().replace(/\/+$/, "")
					: "";
			const email = typeof j.email === "string" ? j.email.trim() : "";
			const apiToken = typeof j.apiToken === "string" ? j.apiToken.trim() : "";
			if (baseUrl || email || apiToken) {
				out.jira = {
					...(baseUrl ? { baseUrl } : {}),
					...(email ? { email } : {}),
					...(apiToken ? { apiToken } : {}),
				};
			}
		}
		return out;
	} catch {
		return {};
	}
}

async function resolveLinearKey(): Promise<{
	apiKey: string | null;
	source: "env" | "file" | "none";
}> {
	const env = process.env.LINEAR_API_KEY?.trim() || "";
	if (env) return { apiKey: env, source: "env" };
	const file = await readStoredForges();
	const key = file.linear?.apiKey?.trim() || "";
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
	const envUrl = process.env.JIRA_BASE_URL?.trim().replace(/\/+$/, "") || "";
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
	const file = await readStoredForges();
	const baseUrl = file.jira?.baseUrl?.trim().replace(/\/+$/, "") || null;
	const email = file.jira?.email?.trim() || null;
	const apiToken = file.jira?.apiToken?.trim() || null;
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
	const r = await execText(cmd, ["auth", "status"], { timeoutMs: 3000 });
	if (r !== null) return { installed: true, loggedIn: true };
	const ver = await execText(cmd, ["--version"], { timeoutMs: 3000 });
	return { installed: ver !== null, loggedIn: false };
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

export async function saveForgesConfig(
	input: SaveForgesInput,
): Promise<ForgesStatus> {
	const path = forgesPath();
	const prev = await readStoredForges();
	const next: StoredForgesConfig = { ...prev };

	if (input.linearApiKey === null) {
		delete next.linear;
	} else if (typeof input.linearApiKey === "string") {
		const k = input.linearApiKey.trim();
		if (k) next.linear = { apiKey: k };
		else delete next.linear;
	}

	if (
		input.jiraBaseUrl === null ||
		input.jiraEmail === null ||
		input.jiraApiToken === null
	) {
		if (
			input.jiraBaseUrl === null &&
			input.jiraEmail === null &&
			input.jiraApiToken === null
		) {
			delete next.jira;
		}
	}
	if (
		input.jiraBaseUrl !== undefined ||
		input.jiraEmail !== undefined ||
		input.jiraApiToken !== undefined
	) {
		const url =
			input.jiraBaseUrl === null
				? ""
				: input.jiraBaseUrl !== undefined
					? input.jiraBaseUrl.trim().replace(/\/+$/, "")
					: (prev.jira?.baseUrl ?? "");
		if (url && !/^https:\/\/[^\s/]+/i.test(url))
			throw new RpcError("bad_request", "jiraBaseUrl: expected https URL");
		const email =
			input.jiraEmail === null
				? ""
				: input.jiraEmail !== undefined
					? input.jiraEmail.trim()
					: (prev.jira?.email ?? "");
		const token =
			input.jiraApiToken === null
				? ""
				: input.jiraApiToken !== undefined
					? input.jiraApiToken.trim()
					: (prev.jira?.apiToken ?? "");
		if (url || email || token) {
			next.jira = {
				...(url ? { baseUrl: url } : {}),
				...(email ? { email } : {}),
				...(token ? { apiToken: token } : {}),
			};
		} else {
			delete next.jira;
		}
	}

	if (!next.linear && !next.jira) {
		await unlink(path).catch(() => {});
	} else {
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		await chmod(path, 0o600).catch(() => {});
	}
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
		.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "");
	return slug.includes("/") ? slug.toLowerCase() : null;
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

/** Matches alphanumeric Linear/Jira keys like `ENG-123` (uppercase prefix, 2-8 chars). */
export function externalKeyFromBranch(
	branch: string | null | undefined,
): string | null {
	if (!branch || branch.length > 250) return null;
	const m = /(?:^|[/_-])([A-Z][A-Z0-9]{1,7}-\d{1,6})(?=$|[/_.-])/.exec(branch);
	if (!m) return null;
	const key = m[1]!;
	const prefix = key.split("-")[0]!;
	return TRACKER_KEY_STOPWORDS.has(prefix) ? null : key;
}

export function externalKeyFromText(
	text: string | null | undefined,
): string | null {
	if (!text) return null;
	const m = /(?:^|[\s([,;:])([A-Z][A-Z0-9]{1,7}-\d{1,6})\b/.exec(
		text.slice(0, 20_000),
	);
	if (!m) return null;
	const key = m[1]!;
	const prefix = key.split("-")[0]!;
	return TRACKER_KEY_STOPWORDS.has(prefix) ? null : key;
}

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

const httpsUrl = (u: unknown): string | null =>
	typeof u === "string" && /^https:\/\/[^\s]+$/i.test(u) ? u : null;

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
): Promise<
	Pick<
		IssueDetails,
		"provider" | "key" | "number" | "issue" | "reason" | "message"
	>
> {
	const r = await runGlab(
		cwd,
		["issue", "view", String(n), "--output", "json"],
		{
			mode: "read",
			timeoutMs: GH_TIMEOUT_MS,
		},
	);
	if (!r.ok) {
		if (r.code === "spawn")
			return {
				provider: "gitlab",
				key: `#${n}`,
				number: n,
				issue: null,
				reason: "gh_missing",
				message: "glab is not installed on the agent's machine.",
			};
		return {
			provider: "gitlab",
			key: `#${n}`,
			number: n,
			issue: null,
			reason: "gh_error",
			message: r.message.slice(0, 300),
		};
	}
	try {
		const raw = JSON.parse(r.stdout) as Record<string, unknown>;
		const { body, truncated } = excerpt(
			typeof raw.description === "string" ? raw.description : "",
		);
		const labelsRaw = Array.isArray(raw.labels) ? raw.labels : [];
		const assigneesRaw = Array.isArray(raw.assignees) ? raw.assignees : [];
		const author = raw.author as { username?: unknown } | undefined;
		const iid = Number(raw.iid ?? n);
		const issue: IssueInfo = {
			provider: "gitlab",
			key: `#${iid}`,
			number: iid,
			title: String(raw.title ?? ""),
			state:
				String(raw.state ?? "").toLowerCase() === "closed" ? "closed" : "open",
			stateReason: null,
			url: httpsUrl(raw.web_url),
			labels: labelsRaw
				.map((l) => ({
					name:
						typeof l === "string"
							? l
							: String((l as { title?: unknown })?.title ?? ""),
					color: null,
				}))
				.filter((l) => l.name),
			assignees: assigneesRaw
				.map((a) => String((a as { username?: unknown })?.username ?? ""))
				.filter(Boolean),
			author: typeof author?.username === "string" ? author.username : null,
			body,
			truncated,
			updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
		};
		return { provider: "gitlab", key: `#${iid}`, number: iid, issue };
	} catch {
		return {
			provider: "gitlab",
			key: `#${n}`,
			number: n,
			issue: null,
			reason: "gh_error",
			message: "Unreadable reply from glab.",
		};
	}
}

async function readLinearIssue(
	key: string,
	fetchImpl: typeof fetch,
): Promise<Pick<
	IssueDetails,
	"provider" | "key" | "number" | "issue" | "reason" | "message"
> | null> {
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
		const res = await fetchImpl("https://api.linear.app/graphql", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: apiKey,
			},
			body: JSON.stringify({ query, variables: { id: key } }),
			signal: AbortSignal.timeout(8000),
		});
		if (!res.ok)
			return {
				provider: "linear",
				key,
				number: null,
				issue: null,
				reason: res.status === 404 ? "not_found" : "gh_error",
				message: `Linear API returned HTTP ${res.status}.`,
			};
		const json = (await res.json()) as {
			data?: {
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
			};
		};
		const item = json.data?.issue;
		if (!item)
			return {
				provider: "linear",
				key,
				number: null,
				issue: null,
				reason: "not_found",
				message: `${key} was not found in Linear.`,
			};
		const st = String(item.state?.type ?? "").toLowerCase();
		const closed = st === "completed" || st === "canceled";
		const { body, truncated } = excerpt(item.description ?? "");
		return {
			provider: "linear",
			key: item.identifier ?? key,
			number: null,
			issue: {
				provider: "linear",
				key: item.identifier ?? key,
				number: 0,
				title: item.title ?? key,
				state: closed ? "closed" : "open",
				stateReason:
					st === "canceled" ? "not_planned" : closed ? "completed" : null,
				url: httpsUrl(item.url),
				labels: (item.labels?.nodes ?? []).slice(0, 20).map((l) => ({
					name: String(l.name ?? ""),
					color: l.color ? l.color.replace(/^#/, "").toLowerCase() : null,
				})),
				assignees:
					item.assignee?.displayName || item.assignee?.name
						? [item.assignee.displayName || item.assignee.name!]
						: [],
				author: item.creator?.displayName || item.creator?.name || null,
				body,
				truncated,
				updatedAt: item.updatedAt ?? null,
			},
		};
	} catch (e) {
		return {
			provider: "linear",
			key,
			number: null,
			issue: null,
			reason: "gh_error",
			message: e instanceof Error ? e.message : "Linear request failed.",
		};
	}
}

async function readJiraIssue(
	key: string,
	fetchImpl: typeof fetch,
): Promise<Pick<
	IssueDetails,
	"provider" | "key" | "number" | "issue" | "reason" | "message"
> | null> {
	const cfg = await resolveJiraConfig();
	if (!cfg.configured || !cfg.baseUrl || !cfg.email || !cfg.apiToken)
		return null;
	const auth = Buffer.from(`${cfg.email}:${cfg.apiToken}`, "utf8").toString(
		"base64",
	);
	try {
		const res = await fetchImpl(
			`${cfg.baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}`,
			{
				headers: {
					Authorization: `Basic ${auth}`,
					Accept: "application/json",
				},
				signal: AbortSignal.timeout(8000),
			},
		);
		if (!res.ok)
			return {
				provider: "jira",
				key,
				number: null,
				issue: null,
				reason: res.status === 404 ? "not_found" : "gh_error",
				message: `Jira API returned HTTP ${res.status}.`,
			};
		const json = (await res.json()) as {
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
		};
		const f = json.fields ?? {};
		const done = f.status?.statusCategory?.key === "done";
		const desc =
			typeof f.description === "string"
				? f.description
				: extractAdfText(f.description);
		const { body, truncated } = excerpt(desc);
		const k = json.key ?? key;
		return {
			provider: "jira",
			key: k,
			number: null,
			issue: {
				provider: "jira",
				key: k,
				number: 0,
				title: f.summary ?? k,
				state: done ? "closed" : "open",
				stateReason: done ? "completed" : null,
				url: httpsUrl(`${cfg.baseUrl}/browse/${encodeURIComponent(k)}`),
				labels: (f.labels ?? []).slice(0, 20).map((name) => ({
					name,
					color: null,
				})),
				assignees: f.assignee?.displayName ? [f.assignee.displayName] : [],
				author: f.reporter?.displayName ?? null,
				body,
				truncated,
				updatedAt: f.updated ?? null,
			},
		};
	} catch (e) {
		return {
			provider: "jira",
			key,
			number: null,
			issue: null,
			reason: "gh_error",
			message: e instanceof Error ? e.message : "Jira request failed.",
		};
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

/**
 * Resolves an alphanumeric key (`ENG-123`) via Linear/Jira, or numeric issue via
 * GitLab when the repo remote is on GitLab. Returns null when standard GitHub
 * handling should run instead.
 */
export async function readForgeIssue(
	cwd: string | null,
	ref: { number?: number | null; key?: string | null },
	opts: { fetchImpl?: typeof fetch } = {},
): Promise<Pick<
	IssueDetails,
	"provider" | "key" | "number" | "issue" | "reason" | "message"
> | null> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	if (ref.key) {
		const lin = await readLinearIssue(ref.key, fetchImpl);
		if (lin && (lin.issue || lin.reason !== "not_found")) return lin;
		const jira = await readJiraIssue(ref.key, fetchImpl);
		if (jira) return jira;
		if (lin) return lin;
		return {
			provider: "linear",
			key: ref.key,
			number: null,
			issue: null,
			reason: "no_github",
			message: `Configure Linear or Jira in Settings to view ${ref.key}.`,
		};
	}
	if (ref.number && cwd) {
		const gl = await readGitLabSlug(cwd);
		if (gl) return readGitLabIssue(cwd, ref.number);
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

	const tasks: Promise<void>[] = [];

	if (want === "all" || want === "github") {
		tasks.push(
			(async () => {
				const repo = cwd ? await issueRepo(cwd).catch(() => null) : null;
				if (!repo || !providers.gh.installed) return;
				const args = [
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
				];
				if (q) args.push("--search", q);
				const r = await runGh(cwd, args, { mode: "read", timeoutMs: 8000 });
				if (!r.ok) return;
				try {
					const rows = JSON.parse(r.stdout) as {
						number: number;
						title: string;
						state: string;
						url?: string;
						labels?: { name?: string }[];
					}[];
					for (const row of rows) {
						items.push({
							id: `github:${repo}#${row.number}`,
							provider: "github",
							key: `#${row.number}`,
							number: row.number,
							title: row.title,
							state:
								String(row.state).toLowerCase() === "closed"
									? "closed"
									: "open",
							url: httpsUrl(row.url),
							labels: (row.labels ?? [])
								.map((l) => String(l.name ?? ""))
								.filter(Boolean),
							branchSuggestion: toBranchSuggestion(row.number, row.title),
							project: repo,
						});
					}
				} catch {}
			})(),
		);
	}

	if (want === "all" || want === "gitlab") {
		tasks.push(
			(async () => {
				const slug = cwd ? await readGitLabSlug(cwd).catch(() => null) : null;
				if (!slug || !providers.glab.installed) return;
				const args = [
					"issue",
					"list",
					"--output",
					"json",
					"--per-page",
					String(limit),
				];
				if (q) args.push("--search", q);
				const r = await runGlab(cwd, args, { mode: "read", timeoutMs: 8000 });
				if (!r.ok) return;
				try {
					const rows = JSON.parse(r.stdout) as {
						iid: number;
						title: string;
						state?: string;
						web_url?: string;
						labels?: string[];
					}[];
					for (const row of rows) {
						items.push({
							id: `gitlab:${slug}#${row.iid}`,
							provider: "gitlab",
							key: `!#${row.iid}`,
							number: row.iid,
							title: row.title,
							state:
								String(row.state).toLowerCase() === "closed"
									? "closed"
									: "open",
							url: httpsUrl(row.web_url),
							labels: Array.isArray(row.labels) ? row.labels.map(String) : [],
							branchSuggestion: toBranchSuggestion(`gl-${row.iid}`, row.title),
							project: slug,
						});
					}
				} catch {}
			})(),
		);
	}

	if (want === "all" || want === "linear") {
		tasks.push(
			(async () => {
				const { apiKey } = await resolveLinearKey();
				if (!apiKey) return;
				const gql = `query($first: Int!, $filter: IssueFilter) {
					issues(first: $first, filter: $filter, orderBy: updatedAt) {
						nodes {
							identifier title url
							state { type }
							labels { nodes { name } }
							team { key }
						}
					}
				}`;
				const filter: Record<string, unknown> = {
					state: { type: { nin: ["completed", "canceled"] } },
				};
				if (q) filter.title = { containsIgnoreCase: q };
				try {
					const res = await fetchImpl("https://api.linear.app/graphql", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: apiKey,
						},
						body: JSON.stringify({
							query: gql,
							variables: { first: limit, filter },
						}),
						signal: AbortSignal.timeout(8000),
					});
					if (!res.ok) return;
					const json = (await res.json()) as {
						data?: {
							issues?: {
								nodes?: {
									identifier: string;
									title: string;
									url?: string;
									state?: { type?: string };
									labels?: { nodes?: { name?: string }[] };
									team?: { key?: string };
								}[];
							};
						};
					};
					for (const node of json.data?.issues?.nodes ?? []) {
						items.push({
							id: `linear:${node.identifier}`,
							provider: "linear",
							key: node.identifier,
							title: node.title,
							state: "open",
							url: httpsUrl(node.url),
							labels: (node.labels?.nodes ?? [])
								.map((l) => String(l.name ?? ""))
								.filter(Boolean),
							branchSuggestion: toBranchSuggestion(node.identifier, node.title),
							...(node.team?.key ? { project: node.team.key } : {}),
						});
					}
				} catch {}
			})(),
		);
	}

	if (want === "all" || want === "jira") {
		tasks.push(
			(async () => {
				const cfg = await resolveJiraConfig();
				if (!cfg.configured || !cfg.baseUrl || !cfg.email || !cfg.apiToken)
					return;
				const auth = Buffer.from(
					`${cfg.email}:${cfg.apiToken}`,
					"utf8",
				).toString("base64");
				const jql = q
					? `statusCategory != Done AND summary ~ "${q.replace(/"/g, '\\"')}" ORDER BY updated DESC`
					: "statusCategory != Done ORDER BY updated DESC";
				try {
					const res = await fetchImpl(
						`${cfg.baseUrl}/rest/api/3/search/jql?${new URLSearchParams({
							jql,
							maxResults: String(limit),
							fields: "summary,status,labels,project",
						})}`,
						{
							headers: {
								Authorization: `Basic ${auth}`,
								Accept: "application/json",
							},
							signal: AbortSignal.timeout(8000),
						},
					);
					if (!res.ok) return;
					const json = (await res.json()) as {
						issues?: {
							key: string;
							fields?: {
								summary?: string;
								labels?: string[];
								project?: { key?: string };
							};
						}[];
					};
					for (const row of json.issues ?? []) {
						const title = row.fields?.summary ?? row.key;
						items.push({
							id: `jira:${row.key}`,
							provider: "jira",
							key: row.key,
							title,
							state: "open",
							url: httpsUrl(
								`${cfg.baseUrl}/browse/${encodeURIComponent(row.key)}`,
							),
							labels: (row.fields?.labels ?? []).map(String),
							branchSuggestion: toBranchSuggestion(row.key, title),
							...(row.fields?.project?.key
								? { project: row.fields.project.key }
								: {}),
						});
					}
				} catch {}
			})(),
		);
	}

	await Promise.all(tasks);
	return { items: items.slice(0, limit), providers };
}
