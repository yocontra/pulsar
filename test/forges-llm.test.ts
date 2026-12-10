import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeBranchOrPr } from "../src/git-actions.ts";
import { stateDir } from "../src/paths.ts";
import { RpcError } from "../src/rpc.ts";
import {
	externalKeyFromBranch,
	externalKeyFromText,
	getForgesStatus,
	gitlabSlug,
	listForgeIssues,
	readForgeIssue,
	saveForgesConfig,
	toBranchSuggestion,
} from "../src/service/forges.ts";
import {
	getLlmStatus,
	saveLlmConfig,
	suggestGitText,
} from "../src/service/llm.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { restoreEnv } from "./helpers.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["AUTHOR", "COMMITTER"]) {
	process.env[`GIT_${k}_NAME`] = "t";
	process.env[`GIT_${k}_EMAIL`] = "t@example.com";
}

let home: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
	"PULSAR_HOME",
	"PULSAR_LLM_API_KEY",
	"PULSAR_LLM_BASE_URL",
	"PULSAR_LLM_MODEL",
	"LINEAR_API_KEY",
	"JIRA_BASE_URL",
	"JIRA_EMAIL",
	"JIRA_API_TOKEN",
];

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "pulsar-forges-home-"));
	for (const k of ENV_KEYS) {
		savedEnv[k] = process.env[k];
		delete process.env[k];
	}
	process.env.PULSAR_HOME = home;
});

afterAll(() => {
	for (const k of ENV_KEYS) restoreEnv(k, savedEnv[k]);
	rmSync(home, { recursive: true, force: true });
	cleanupRepos();
});

describe("mergeBranchOrPr and linked worktree cleanup", () => {
	test("squash-merges a linked worktree onto main and cleans up worktree + branch", async () => {
		const repo = gitRepo();
		const wt = join(tmpFolder(), "wt-feat");
		g(repo, "worktree", "add", "-b", "feat/squash-me", wt, "main");
		writeFileSync(join(wt, "feature.ts"), "export const ok = true;\n");
		g(wt, "add", "feature.ts");
		g(wt, "commit", "-q", "-m", "add feature");

		const res = await mergeBranchOrPr(wt, {
			method: "squash",
			deleteBranch: true,
			removeWorktree: true,
		});
		expect(res.ok).toBe(true);
		expect(res.via).toBe("local");
		expect(res.method).toBe("squash");
		expect(res.branch).toBe("feat/squash-me");
		expect(res.target).toBe("main");
		expect(res.worktreeRemoved).toBe(true);
		expect(res.branchDeleted).toBe(true);
		expect(existsSync(wt)).toBe(false);
		expect(readFileSync(join(repo, "feature.ts"), "utf8")).toBe(
			"export const ok = true;\n",
		);
		expect(g(repo, "branch", "--list", "feat/squash-me").trim()).toBe("");
	});

	test("merge method creates merge commit and respects removeWorktree guards", async () => {
		const repo = gitRepo();
		const wt = join(tmpFolder(), "wt-dirty");
		g(repo, "worktree", "add", "-b", "feat/merge-me", wt, "main");
		writeFileSync(join(wt, "a.ts"), "export const a = 1;\n");
		g(wt, "add", "a.ts");
		g(wt, "commit", "-q", "-m", "a");
		writeFileSync(join(wt, "untracked.txt"), "dirty\n");

		let dirtyErr = "";
		try {
			await mergeBranchOrPr(wt, {
				method: "merge",
				removeWorktree: true,
			});
		} catch (e) {
			dirtyErr = e instanceof RpcError ? e.code : String(e);
		}
		expect(dirtyErr).toBe("git_refused");

		rmSync(join(wt, "untracked.txt"));
		const merged = await mergeBranchOrPr(wt, {
			method: "merge",
			deleteBranch: true,
			removeWorktree: false,
		});
		expect(merged.ok).toBe(true);
		// Branch stays intact when its linked worktree is retained (git keeps it checked out).
		expect(merged.branchDeleted).toBe(false);
		expect(merged.worktreeRemoved).toBe(false);
		expect(existsSync(wt)).toBe(true);
		expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe(
			"export const a = 1;\n",
		);

		g(repo, "worktree", "remove", "--force", wt);

		g(repo, "checkout", "-q", "-b", "feat/primary");
		writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
		g(repo, "add", "b.ts");
		g(repo, "commit", "-q", "-m", "b");

		let primaryErr = "";
		try {
			await mergeBranchOrPr(repo, {
				method: "squash",
				removeWorktree: true,
			});
		} catch (e) {
			primaryErr = e instanceof RpcError ? e.code : String(e);
		}
		expect(primaryErr).toBe("git_refused");
	});
});

describe("LLM commit & PR suggestions", () => {
	test("falls back deterministically without API key and calls OpenAI endpoint when configured", async () => {
		const repo = gitRepo();
		g(repo, "checkout", "-q", "-b", "fix/123-auth-race");
		writeFileSync(join(repo, "auth.ts"), "export const fixed = true;\n");

		const hCommit = await suggestGitText(repo, { kind: "commit" });
		expect(hCommit.source).toBe("heuristic");
		expect(hCommit.message).toBeTruthy();

		const hPr = await suggestGitText(repo, { kind: "pr" });
		expect(hPr.source).toBe("heuristic");
		expect(hPr.title).toBeTruthy();
		expect(hPr.body).toBeTruthy();

		const status = await saveLlmConfig({
			baseUrl: "https://llm.example.test/v1",
			model: "fast-model",
			apiKey: "sk-secret-key",
		});
		expect(status.configured).toBe(true);
		expect(status.source).toBe("file");
		expect(status.model).toBe("fast-model");
		expect((status as unknown as { apiKey?: string }).apiKey).toBeUndefined();

		const fileMode = statSync(join(stateDir(), "llm.json")).mode & 0o777;
		expect(fileMode).toBe(0o600);
		expect(await getLlmStatus()).toEqual(status);

		const llmPr = await suggestGitText(
			repo,
			{ kind: "pr", files: ["auth.ts"] },
			{
				fetchImpl: (async () =>
					new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										content: JSON.stringify({
											title: "Fix auth token race",
											body: "## Summary\n- Serialize refresh calls",
										}),
									},
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					)) as unknown as typeof fetch,
			},
		);
		expect(llmPr.source).toBe("llm");
		expect(llmPr.model).toBe("fast-model");
		expect(llmPr.title).toBe("Fix auth token race");
		expect(llmPr.body).toContain("Serialize refresh calls");

		await saveLlmConfig({ clear: true });
		expect((await getLlmStatus()).configured).toBe(false);
	});
});

describe("Multi-forge adapters (forges.ts)", () => {
	test("parses GitLab slugs and external issue keys cleanly", () => {
		expect(gitlabSlug("git@gitlab.com:acme/sub/app.git")).toBe("acme/sub/app");
		expect(gitlabSlug("https://gitlab.company.com/platform/core.git")).toBe(
			"platform/core",
		);
		expect(gitlabSlug("git@github.com:acme/app.git")).toBeNull();
		expect(externalKeyFromBranch("fix/ENG-104-passkey")).toBe("ENG-104");
		expect(externalKeyFromBranch("OPS-88/worktree")).toBe("OPS-88");
		expect(externalKeyFromBranch("feat-12/worktree")).toBeNull();
		expect(externalKeyFromText("Fixes JIRA-42 and PROJ-9")).toBe("JIRA-42");
		expect(toBranchSuggestion("ENG-104", "Zero-downtime rotation!")).toBe(
			"feat/eng-104-zero-downtime-rotation",
		);
	});

	test("persists Linear & Jira creds at 0600, masks secrets, and queries mocked APIs", async () => {
		const saved = await saveForgesConfig({
			linearApiKey: "lin_api_test_123",
			jiraBaseUrl: "https://acme.atlassian.net",
			jiraEmail: "dev@acme.test",
			jiraApiToken: "jira_tok_456",
		});
		expect(saved.linear.configured).toBe(true);
		expect(saved.linear.source).toBe("file");
		expect(saved.jira.configured).toBe(true);
		expect(saved.jira.baseUrl).toBe("https://acme.atlassian.net");
		expect(saved.jira.email).toBe("dev@acme.test");
		expect(
			(saved.linear as unknown as { apiKey?: string }).apiKey,
		).toBeUndefined();
		expect(
			(saved.jira as unknown as { apiToken?: string }).apiToken,
		).toBeUndefined();

		const fileMode = statSync(join(stateDir(), "forges.json")).mode & 0o777;
		expect(fileMode).toBe(0o600);
		const fetchedStatus = await getForgesStatus({ probe: false });
		expect(fetchedStatus.linear.configured).toBe(true);
		expect(fetchedStatus.jira.configured).toBe(true);

		const fetchMock = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("api.linear.app")) {
				return new Response(
					JSON.stringify({
						data: {
							issue: {
								id: "lin-1",
								identifier: "ENG-104",
								title: "Rotate passkeys smoothly",
								description: "Details here",
								url: "https://linear.app/acme/issue/ENG-104",
								updatedAt: "2026-12-01T00:00:00Z",
								state: { name: "In Progress", type: "started" },
								assignee: { name: "Alice" },
								creator: { name: "Bob" },
								labels: { nodes: [{ name: "security", color: "#0055ff" }] },
							},
							issues: {
								nodes: [
									{
										id: "lin-1",
										identifier: "ENG-104",
										title: "Rotate passkeys smoothly",
										description: "Details here",
										url: "https://linear.app/acme/issue/ENG-104",
										state: { type: "started" },
										team: { key: "ENG" },
										labels: { nodes: [{ name: "security" }] },
									},
								],
							},
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.includes("atlassian.net/rest/api/3/search/jql")) {
				return new Response(
					JSON.stringify({
						issues: [
							{
								id: "1001",
								key: "OPS-88",
								fields: {
									summary: "Clean stale worktrees",
									status: { name: "To Do", statusCategory: { key: "new" } },
									labels: ["ops"],
									project: { key: "OPS" },
									description: "Remove orphaned worktree folders",
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const linIssue = await readForgeIssue(
			null,
			{ key: "ENG-104" },
			{ fetchImpl: fetchMock },
		);
		expect(linIssue?.provider).toBe("linear");
		expect(linIssue?.issue?.title).toBe("Rotate passkeys smoothly");

		const listed = await listForgeIssues({
			cwd: null,
			provider: "all",
			fetchImpl: fetchMock,
		});
		expect(listed.items.some((i) => i.key === "ENG-104")).toBe(true);
		expect(listed.items.some((i) => i.key === "OPS-88")).toBe(true);

		const cleared = await saveForgesConfig({
			linearApiKey: null,
			jiraApiToken: null,
			jiraBaseUrl: null,
			jiraEmail: null,
		});
		expect(cleared.linear.configured).toBe(false);
		expect(cleared.jira.configured).toBe(false);
	});
});
