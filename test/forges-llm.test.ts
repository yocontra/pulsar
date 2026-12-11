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
import { errorCodeOf, restoreEnv } from "./helpers.ts";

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

test("mergeBranchOrPr squash-merges worktree, merges cleanly & enforces removeWorktree guards", async () => {
	const repo1 = gitRepo();
	const wt1 = join(tmpFolder(), "wt-feat");
	g(repo1, "worktree", "add", "-b", "feat/squash-me", wt1, "main");
	writeFileSync(join(wt1, "feature.ts"), "export const ok = true;\n");
	g(wt1, "add", "feature.ts");
	g(wt1, "commit", "-q", "-m", "add feature");
	expect(
		await mergeBranchOrPr(wt1, {
			method: "squash",
			deleteBranch: true,
			removeWorktree: true,
		}),
	).toMatchObject({
		ok: true,
		via: "local",
		method: "squash",
		branch: "feat/squash-me",
		target: "main",
		worktreeRemoved: true,
		branchDeleted: true,
	});
	expect([
		existsSync(wt1),
		readFileSync(join(repo1, "feature.ts"), "utf8"),
		g(repo1, "branch", "--list", "feat/squash-me").trim(),
	]).toEqual([false, "export const ok = true;\n", ""]);

	const repo2 = gitRepo();
	const wt2 = join(tmpFolder(), "wt-dirty");
	g(repo2, "worktree", "add", "-b", "feat/merge-me", wt2, "main");
	writeFileSync(join(wt2, "a.ts"), "export const a = 1;\n");
	g(wt2, "add", "a.ts");
	g(wt2, "commit", "-q", "-m", "a");
	writeFileSync(join(wt2, "untracked.txt"), "dirty\n");
	expect(
		await errorCodeOf(
			mergeBranchOrPr(wt2, { method: "merge", removeWorktree: true }),
		),
	).toBe("git_refused");

	rmSync(join(wt2, "untracked.txt"));
	expect(
		await mergeBranchOrPr(wt2, {
			method: "merge",
			deleteBranch: true,
			removeWorktree: false,
		}),
	).toMatchObject({
		ok: true,
		branchDeleted: false,
		worktreeRemoved: false,
	});
	expect([existsSync(wt2), readFileSync(join(repo2, "a.ts"), "utf8")]).toEqual([
		true,
		"export const a = 1;\n",
	]);
	g(repo2, "worktree", "remove", "--force", wt2);

	g(repo2, "checkout", "-q", "-b", "feat/primary");
	writeFileSync(join(repo2, "b.ts"), "export const b = 2;\n");
	g(repo2, "add", "b.ts");
	g(repo2, "commit", "-q", "-m", "b");
	expect(
		await errorCodeOf(
			mergeBranchOrPr(repo2, { method: "squash", removeWorktree: true }),
		),
	).toBe("git_refused");
});

test("LLM suggestions fall back heuristically, store 0600 masked config & call OpenAI endpoint", async () => {
	const repo = gitRepo();
	g(repo, "checkout", "-q", "-b", "fix/123-auth-race");
	writeFileSync(join(repo, "auth.ts"), "export const fixed = true;\n");

	const hCommit = await suggestGitText(repo, { kind: "commit" });
	expect([hCommit.source, Boolean(hCommit.message)]).toEqual([
		"heuristic",
		true,
	]);
	const hPr = await suggestGitText(repo, { kind: "pr" });
	expect([hPr.source, Boolean(hPr.title), Boolean(hPr.body)]).toEqual([
		"heuristic",
		true,
		true,
	]);

	const status = await saveLlmConfig({
		baseUrl: "https://llm.example.test/v1",
		model: "fast-model",
		apiKey: "sk-secret-key",
	});
	expect(status).toMatchObject({
		configured: true,
		source: "file",
		model: "fast-model",
	});
	expect((status as unknown as { apiKey?: string }).apiKey).toBeUndefined();
	expect(statSync(join(stateDir(), "llm.json")).mode & 0o777).toBe(0o600);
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
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				)) as unknown as typeof fetch,
		},
	);
	expect(llmPr).toMatchObject({
		source: "llm",
		model: "fast-model",
		title: "Fix auth token race",
	});
	expect(llmPr.body).toContain("Serialize refresh calls");

	await saveLlmConfig({ clear: true });
	expect((await getLlmStatus()).configured).toBe(false);
});

describe("Multi-forge adapters (forges.ts)", () => {
	test("parses GitLab slugs/issue keys, stores 0600 masked creds & queries Linear/Jira", async () => {
		expect([
			gitlabSlug("git@gitlab.com:acme/sub/app.git"),
			gitlabSlug("https://gitlab.company.com/platform/core.git"),
			gitlabSlug("git@github.com:acme/app.git"),
			externalKeyFromBranch("fix/ENG-104-passkey"),
			externalKeyFromBranch("OPS-88/worktree"),
			externalKeyFromBranch("feat-12/worktree"),
			externalKeyFromText("Fixes JIRA-42 and PROJ-9"),
			toBranchSuggestion("ENG-104", "Zero-downtime rotation!"),
		]).toEqual([
			"acme/sub/app",
			"platform/core",
			null,
			"ENG-104",
			"OPS-88",
			null,
			"JIRA-42",
			"feat/eng-104-zero-downtime-rotation",
		]);

		const saved = await saveForgesConfig({
			linearApiKey: "lin_api_test_123",
			jiraBaseUrl: "https://acme.atlassian.net",
			jiraEmail: "dev@acme.test",
			jiraApiToken: "jira_tok_456",
		});
		expect(saved.linear).toMatchObject({ configured: true, source: "file" });
		expect(saved.jira).toMatchObject({
			configured: true,
			baseUrl: "https://acme.atlassian.net",
			email: "dev@acme.test",
		});
		expect([
			(saved.linear as unknown as { apiKey?: string }).apiKey,
			(saved.jira as unknown as { apiToken?: string }).apiToken,
		]).toEqual([undefined, undefined]);
		expect(statSync(join(stateDir(), "forges.json")).mode & 0o777).toBe(0o600);
		expect(await getForgesStatus({ probe: false })).toMatchObject({
			linear: { configured: true },
			jira: { configured: true },
		});

		const fetchMock = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("api.linear.app"))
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
			if (url.includes("atlassian.net/rest/api/3/search/jql"))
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
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		expect(
			await readForgeIssue(null, { key: "ENG-104" }, { fetchImpl: fetchMock }),
		).toMatchObject({
			provider: "linear",
			issue: { title: "Rotate passkeys smoothly" },
		});
		const listed = await listForgeIssues({
			cwd: null,
			provider: "all",
			fetchImpl: fetchMock,
		});
		expect([
			listed.items.some((i) => i.key === "ENG-104"),
			listed.items.some((i) => i.key === "OPS-88"),
		]).toEqual([true, true]);

		const cleared = await saveForgesConfig({
			linearApiKey: null,
			jiraApiToken: null,
			jiraBaseUrl: null,
			jiraEmail: null,
		});
		expect([cleared.linear.configured, cleared.jira.configured]).toEqual([
			false,
			false,
		]);
	});
});
