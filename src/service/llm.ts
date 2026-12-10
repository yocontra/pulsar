import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitStatus } from "../git-actions.ts";
import { runGit } from "../git-write.ts";
import type {
	GitSuggestParams,
	GitSuggestResult,
	LlmConfigStatus,
} from "../http/wire.ts";
import { stateDir } from "../paths.ts";
import { RpcError } from "../rpc.ts";

/**
 * Optional fast OpenAI-compatible commit message and PR description suggestions
 * plus `<stateDir()>/llm.json` configuration (0600, never stored inside any
 * project repo, never echoed back over HTTP). Falls back deterministically to
 * local change heuristics when unconfigured or offline.
 */

export const DEFAULT_LLM_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_LLM_MODEL = "gpt-4o-mini";

interface StoredLlmConfig {
	baseUrl?: string;
	apiKey?: string;
	model?: string;
}

function configPath(): string {
	return join(stateDir(), "llm.json");
}

async function readStoredLlm(): Promise<StoredLlmConfig | null> {
	try {
		const raw = await readFile(configPath(), "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return null;
		const rec = parsed as Record<string, unknown>;
		return {
			...(typeof rec.baseUrl === "string" && rec.baseUrl.trim()
				? { baseUrl: rec.baseUrl.trim().replace(/\/+$/, "") }
				: {}),
			...(typeof rec.apiKey === "string" && rec.apiKey.trim()
				? { apiKey: rec.apiKey.trim() }
				: {}),
			...(typeof rec.model === "string" && rec.model.trim()
				? { model: rec.model.trim() }
				: {}),
		};
	} catch {
		return null;
	}
}

async function resolveLlmConfig(): Promise<{
	configured: boolean;
	baseUrl: string;
	model: string;
	apiKey: string | null;
	source: "env" | "file" | "none";
}> {
	const file = await readStoredLlm();
	const envKey = process.env.PULSAR_LLM_API_KEY?.trim() || "";
	const envBase = process.env.PULSAR_LLM_BASE_URL?.trim().replace(/\/+$/, "");
	const envModel = process.env.PULSAR_LLM_MODEL?.trim();
	const fileKey = file?.apiKey?.trim() || "";
	const apiKey = envKey || fileKey || null;
	const source: "env" | "file" | "none" = envKey
		? "env"
		: fileKey
			? "file"
			: "none";
	return {
		configured: Boolean(apiKey),
		baseUrl: envBase || file?.baseUrl || DEFAULT_LLM_BASE_URL,
		model: envModel || file?.model || DEFAULT_LLM_MODEL,
		apiKey,
		source,
	};
}

export async function getLlmStatus(): Promise<LlmConfigStatus> {
	const cfg = await resolveLlmConfig();
	return {
		configured: cfg.configured,
		baseUrl: cfg.baseUrl,
		model: cfg.model,
		source: cfg.source,
	};
}

export interface SaveLlmInput {
	baseUrl?: string;
	apiKey?: string;
	model?: string;
	clear?: boolean;
}

export async function saveLlmConfig(
	input: SaveLlmInput,
): Promise<LlmConfigStatus> {
	const path = configPath();
	if (input.clear) {
		await unlink(path).catch(() => {});
		return getLlmStatus();
	}
	const prev = (await readStoredLlm()) ?? {};
	const nextBase =
		input.baseUrl !== undefined
			? input.baseUrl.trim().replace(/\/+$/, "")
			: prev.baseUrl;
	if (nextBase && !/^https?:\/\/[^\s/]+/i.test(nextBase))
		throw new RpcError("bad_request", "baseUrl: expected http(s) URL");
	const nextModel = input.model !== undefined ? input.model.trim() : prev.model;
	const nextKey =
		input.apiKey !== undefined ? input.apiKey.trim() : prev.apiKey;
	const out: StoredLlmConfig = {
		...(nextBase ? { baseUrl: nextBase } : {}),
		...(nextModel ? { model: nextModel } : {}),
		...(nextKey ? { apiKey: nextKey } : {}),
	};
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await writeFile(path, `${JSON.stringify(out, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	await chmod(path, 0o600).catch(() => {});
	return getLlmStatus();
}

function inferType(paths: string[]): string {
	if (paths.length === 0) return "chore";
	const allTest = paths.every(
		(p) =>
			/(?:^|\/)(?:test|tests|e2e|__tests__)\//i.test(p) ||
			/\.(?:test|spec)\.[^.]+$/i.test(p),
	);
	if (allTest) return "test";
	const allDocs = paths.every(
		(p) => /\.md$/i.test(p) || /(?:^|\/)docs\//i.test(p),
	);
	if (allDocs) return "docs";
	const joined = paths.join("\n").toLowerCase();
	if (/\b(?:fix|bug|patch|error|conflict|retry|wake|auth)\b/.test(joined))
		return "fix";
	return "feat";
}

function inferScope(paths: string[]): string | null {
	if (paths.length === 0) return null;
	const dirs = new Set<string>();
	for (const p of paths) {
		const segs = p.split("/").filter(Boolean);
		if (segs.length >= 2) {
			const top =
				segs[0] === "src" || segs[0] === "web" ? (segs[1] ?? segs[0]) : segs[0];
			if (top) dirs.add(top.replace(/\.[^.]+$/, ""));
		} else if (segs[0]) {
			dirs.add(segs[0].replace(/\.[^.]+$/, ""));
		}
	}
	if (dirs.size === 1) return [...dirs][0]!;
	return null;
}

function shortSubjectList(paths: string[]): string {
	const names = paths
		.slice(0, 3)
		.map((p) => p.split("/").pop() || p)
		.filter(Boolean);
	if (names.length === 0) return "update workspace changes";
	const rest = paths.length - names.length;
	return rest > 0
		? `update ${names.join(", ")} (+${rest} more)`
		: `update ${names.join(", ")}`;
}

function branchToTitle(branch: string | null): string {
	if (!branch) return "Update branch changes";
	const cleaned = branch
		.replace(/^[^/]+\//, "")
		.replace(/[-_]+/g, " ")
		.trim();
	if (!cleaned) return branch;
	return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function parseJsonResponse(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	const stripped = trimmed
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	try {
		const parsed = JSON.parse(stripped) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function suggestGitText(
	cwd: string | null,
	params: GitSuggestParams,
	opts: { fetchImpl?: typeof fetch } = {},
): Promise<GitSuggestResult> {
	if (!cwd) throw new RpcError("bad_request", "Agent has no workspace.");
	const files = (params.files ?? []).filter(Boolean).slice(0, 200);
	const diffArgs = files.length
		? ["diff", "--stat", "HEAD", "--", ...files]
		: ["diff", "--stat", "HEAD"];
	const patchArgs = files.length
		? ["diff", "-U3", "HEAD", "--", ...files]
		: ["diff", "-U3", "HEAD"];
	const [statusRes, statRes, patchRes, branchRes, gst] = await Promise.all([
		runGit(
			cwd,
			["status", "--short", ...(files.length ? ["--", ...files] : [])],
			{
				mode: "read",
				lane: "user",
			},
		),
		runGit(cwd, diffArgs, { mode: "read", lane: "user" }),
		runGit(cwd, patchArgs, {
			mode: "read",
			lane: "user",
			maxBuffer: 2 * 1024 * 1024,
		}),
		runGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], {
			mode: "read",
			lane: "user",
		}),
		gitStatus("", cwd, { pr: false }).catch(() => null),
	]);
	const statusLines = statusRes.ok
		? statusRes.stdout
				.split("\n")
				.map((l: string) => l.trim())
				.filter(Boolean)
		: [];
	const changedPaths =
		files.length > 0
			? files
			: statusLines
					.map((l: string) => l.replace(/^[MADRCU?!]{1,2}\s+/, "").trim())
					.filter(Boolean);
	const branch = branchRes.ok ? branchRes.stdout.trim() || null : null;

	let commits: string[] = [];
	if (params.kind === "pr" && branch) {
		const def = gst?.defaultBranch ?? null;
		const range = def ? `${def}..HEAD` : "-n 15";
		const logArgs =
			range === "-n 15"
				? ["log", "--oneline", "-n", "15"]
				: ["log", "--oneline", "-n", "20", range];
		const logRes = await runGit(cwd, logArgs, { mode: "read", lane: "user" });
		if (logRes.ok)
			commits = logRes.stdout
				.split("\n")
				.map((l: string) => l.trim())
				.filter(Boolean);
	}

	const type = inferType(changedPaths);
	const scope = inferScope(changedPaths);
	const heuristicCommit = `${type}${scope ? `(${scope})` : ""}: ${shortSubjectList(changedPaths)}`;
	const heuristicPrTitle =
		commits.length === 1
			? commits[0]!.replace(/^[a-f0-9]+\s+/i, "")
			: branchToTitle(branch);
	const prLines: string[] = ["## Summary"];
	if (commits.length > 0) {
		for (const c of commits.slice(0, 8))
			prLines.push(`- ${c.replace(/^[a-f0-9]+\s+/i, "")}`);
	} else if (changedPaths.length > 0) {
		for (const p of changedPaths.slice(0, 10))
			prLines.push(`- Update \`${p}\``);
	} else {
		prLines.push(`- Merge updates from \`${branch ?? "current branch"}\``);
	}
	const heuristic: GitSuggestResult =
		params.kind === "commit"
			? { source: "heuristic", message: heuristicCommit }
			: {
					source: "heuristic",
					title: heuristicPrTitle.slice(0, 120),
					body: prLines.join("\n"),
				};

	const cfg = await resolveLlmConfig();
	if (!cfg.configured || !cfg.apiKey) return heuristic;

	const diffExcerpt = (patchRes.ok ? patchRes.stdout : "").slice(0, 10_000);
	const statExcerpt = (statRes.ok ? statRes.stdout : "").slice(0, 2000);
	const system =
		params.kind === "commit"
			? 'Generate one concise Conventional Commit message for the changes. Reply with strict JSON: {"message":"<subject and optional short body>"}.'
			: 'Generate a clear GitHub PR title and short markdown body summarizing the changes. Reply with strict JSON: {"title":"...","body":"..."}.';
	const userPrompt = [
		`Branch: ${branch ?? "(detached)"}`,
		...(commits.length ? [`Commits:\n${commits.join("\n")}`] : []),
		...(statExcerpt ? [`Diff stat:\n${statExcerpt}`] : []),
		...(changedPaths.length
			? [`Files:\n${changedPaths.slice(0, 40).join("\n")}`]
			: []),
		...(diffExcerpt ? [`Patch:\n${diffExcerpt}`] : []),
	].join("\n\n");

	try {
		const fetchImpl = opts.fetchImpl ?? fetch;
		const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${cfg.apiKey}`,
			},
			body: JSON.stringify({
				model: cfg.model,
				temperature: 0.2,
				max_tokens: 320,
				response_format: { type: "json_object" },
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: userPrompt },
				],
			}),
			signal: AbortSignal.timeout(12_000),
		});
		if (!res.ok) return heuristic;
		const json = (await res.json()) as {
			choices?: { message?: { content?: string } }[];
		};
		const content = json.choices?.[0]?.message?.content;
		if (typeof content !== "string" || !content.trim()) return heuristic;
		const obj = parseJsonResponse(content);
		if (!obj) return heuristic;
		if (params.kind === "commit") {
			const msg =
				typeof obj.message === "string"
					? obj.message.trim().slice(0, 2000)
					: "";
			return msg
				? { source: "llm", model: cfg.model, message: msg }
				: heuristic;
		}
		const title =
			typeof obj.title === "string" ? obj.title.trim().slice(0, 250) : "";
		const body =
			typeof obj.body === "string" ? obj.body.trim().slice(0, 12_000) : "";
		return title ? { source: "llm", model: cfg.model, title, body } : heuristic;
	} catch {
		return heuristic;
	}
}
