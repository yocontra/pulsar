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
const savedEnv: Record<string, string | undefined> = {},
	ENV_KEYS = [
		"PULSAR_HOME",
		"PULSAR_LLM_API_KEY",
		"PULSAR_LLM_BASE_URL",
		"PULSAR_LLM_MODEL",
		"LINEAR_API_KEY",
		"JIRA_BASE_URL",
		"JIRA_EMAIL",
		"JIRA_API_TOKEN",
	],
	jsonRes = (body: unknown) =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});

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
	const repo1 = gitRepo(),
		wt1 = join(tmpFolder(), "wt-feat");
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

	const repo2 = gitRepo(),
		wt2 = join(tmpFolder(), "wt-dirty");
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
	g(repo2, "worktree", "remove", "--force", wt2);
});

test("Git drafts use an installed CLI over stdin, ignore legacy API keys and fall back on failure", async () => {
	const repo = gitRepo();
	g(repo, "checkout", "-q", "-b", "fix/123-auth-race");
	writeFileSync(join(repo, "auth.ts"), "export const fixed = true;\n");
	const path = process.env.PATH;
	const fake = join(home, "claude");
	try {
		process.env.PATH = `${home}:${path}`;
		process.env.PULSAR_LLM_API_KEY = "must-not-be-used";
		expect((await suggestGitText(repo, { kind: "commit" })).source).toBe(
			"heuristic",
		);
		await expect(saveLlmConfig({ harness: "../claude" })).rejects.toThrow();
		if (process.platform === "win32") return;
		writeFileSync(
			fake,
			`#!/bin/sh
test "$1" = "-p" || exit 1
test -z "$PULSAR_LLM_API_KEY" || exit 1
case "$(cat)" in
 *Conventional*) echo '{"message":"fix: serialize refresh"}';;
 *) echo '{"title":"Fix auth token race","body":"Serialize refresh calls"}';;
esac
`,
			{ mode: 0o700 },
		);
		const status = await saveLlmConfig({ harness: "claude" });
		expect(status.configured).toBe(true);
		expect((await getLlmStatus()).harness).toBe("claude");
		expect(statSync(join(stateDir(), "llm.json")).mode & 0o777).toBe(0o600);
		expect(await suggestGitText(repo, { kind: "commit" })).toMatchObject({
			source: "llm",
			message: "fix: serialize refresh",
		});
		expect(await suggestGitText(repo, { kind: "pr" })).toMatchObject({
			source: "llm",
			title: "Fix auth token race",
		});
		writeFileSync(fake, "#!/bin/sh\nexit 1\n");
		expect((await suggestGitText(repo, { kind: "commit" })).source).toBe(
			"heuristic",
		);
	} finally {
		process.env.PATH = path;
		delete process.env.PULSAR_LLM_API_KEY;
		await saveLlmConfig({ clear: true });
	}
});

describe("Multi-forge adapters (forges.ts)", () => {
	test("parses GitLab slugs/issue keys, stores 0600 masked creds & queries Linear/Jira", async () => {
		expect([
			gitlabSlug("git@gitlab.com:acme/sub/app.git"),
			gitlabSlug("git@github.com:acme/app.git"),
			externalKeyFromBranch("fix/ENG-104-passkey"),
			externalKeyFromText("Fixes JIRA-42 and PROJ-9"),
			externalKeyFromText("Fix the SHA-256 check for ENG-123"),
			externalKeyFromBranch("fix/UTF-8-ENG-42"),
			externalKeyFromText("Use SHA-256 and UTF-8"),
			toBranchSuggestion("ENG-104", "Zero-downtime rotation!"),
		]).toEqual([
			"acme/sub/app",
			null,
			"ENG-104",
			"JIRA-42",
			"ENG-123",
			"ENG-42",
			null,
			"feat/eng-104-zero-downtime-rotation",
		]);

		const saved = await saveForgesConfig({
			linearApiKey: "lin_api_test_123",
			jiraBaseUrl: "https://acme.atlassian.net",
			jiraEmail: "dev@acme.test",
			jiraApiToken: "jira_tok_456",
		});
		expect([
			saved.linear.configured,
			saved.jira,
			(saved.linear as unknown as { apiKey?: string }).apiKey,
			(saved.jira as unknown as { apiToken?: string }).apiToken,
			statSync(join(stateDir(), "forges.json")).mode & 0o777,
			await getForgesStatus({ probe: false }),
		]).toMatchObject([
			true,
			{
				configured: true,
				baseUrl: "https://acme.atlassian.net",
				email: "dev@acme.test",
			},
			undefined,
			undefined,
			process.platform === "win32" ? 0o666 : 0o600,
			{ linear: { configured: true }, jira: { configured: true } },
		]);

		const linearNode = {
				id: "lin-1",
				identifier: "ENG-104",
				title: "Rotate passkeys smoothly",
				description: "Details",
				url: "https://linear.app/acme/issue/ENG-104",
				state: { name: "In Progress", type: "started" },
				labels: { nodes: [{ name: "security" }] },
			},
			fetchMock = (async (input: string | URL | Request) => {
				const url = String(input);
				if (url.includes("api.linear.app"))
					return jsonRes({
						data: { issue: linearNode, issues: { nodes: [linearNode] } },
					});
				if (url.includes("atlassian.net/rest/api/3/search/jql"))
					return jsonRes({
						issues: [
							{
								id: "1001",
								key: "OPS-88",
								fields: {
									summary: "Clean stale worktrees",
									status: { name: "To Do", statusCategory: { key: "new" } },
									labels: ["ops"],
									project: { key: "OPS" },
								},
							},
						],
					});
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
