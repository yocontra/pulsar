import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseClaude } from "../src/harnesses/claude-transcript.ts";
import {
	forgetIssues,
	issueFromBranch,
	issueFromPr,
	issueFromPrBody,
	issueFromText,
	issueRepo,
	readIssue,
	toIssue,
} from "../src/issues.ts";
import { matches, parseSelector } from "../src/selector.ts";
import { cleanupRepos, g, gitRepo } from "./git-repo.ts";
import { withEnv, withTempDir } from "./helpers.ts";
import { createServiceRig, setupFakeGh } from "./http-harness.ts";
import { claudeUser, jsonl } from "./transcript-builders.ts";

const gh = setupFakeGh();
const ISSUE = {
	number: 1378,
	title: "Crash on start",
	state: "OPEN",
	stateReason: "",
	url: "https://github.com/acme/demo/issues/1378",
	labels: [
		{ name: "bug", color: "D73A4A" },
		{ name: "bad", color: "red;x" },
	],
	assignees: [{ login: "octo" }],
	author: { login: "reporter" },
	body: "It **crashes**.",
	updatedAt: "2026-11-20T10:00:00Z",
};

afterAll(() => cleanupRepos());
beforeEach(() => forgetIssues());

test("issue parsing, readIssue, issueFromPr & remote IssueOps", async () => {
	expect(issueFromBranch("contra/1378-foo")).toBe(1378);
	expect(issueFromBranch("2026-11-14-notes")).toBeNull();
	expect(
		issueFromPrBody(
			"Resolves https://github.com/acme/demo/issues/14",
			"acme/demo",
		),
	).toBe(14);
	expect(issueFromPrBody("`Fixes #12`", "acme/demo")).toBeNull();
	expect(issueFromText("Review PR #12, then #40", "acme/demo", 12)).toBe(40);
	expect(toIssue({ ...ISSUE, url: "javascript:alert(1)" })).toMatchObject({
		number: 1378,
		state: "open",
		url: null,
		labels: [
			{ name: "bug", color: "d73a4a" },
			{ name: "bad", color: null },
		],
	});

	const repo = gitRepo();
	g(repo, "remote", "add", "origin", "https://github.com/acme/demo.git");
	gh.set({
		prs: {
			"5": {
				body: "Fixes #3",
				closingIssuesReferences: [
					{ number: 4, repository: { owner: { login: "acme" }, name: "demo" } },
				],
			},
		},
		issues: { "1378": ISSUE },
	});
	expect(await issueRepo(repo)).toBe("acme/demo");
	expect((await readIssue(repo, 1378)).issue?.title).toBe("Crash on start");
	expect((await readIssue(repo, 9)).reason).toBe("not_found");
	expect(await issueFromPr(repo, 5)).toBe(4);
	gh.set({ prs: {}, mode: "logged_out" });
	expect((await readIssue(repo, 11)).reason).toBe("gh_logged_out");
});

describe("detection in the daemon", () => {
	test("branch, first message, tag, selector, PR lookup & identity isolation", () =>
		withTempDir("pulsar-issues-", async (dir) => {
			const log = join(dir, "m.jsonl");
			writeFileSync(log, jsonl(claudeUser("Work on #77 please")));
			const repo = gitRepo();
			g(repo, "remote", "add", "origin", "https://github.com/acme/demo.git");
			gh.set({
				prs: { "5": { body: "Fixes #31", closingIssuesReferences: [] } },
			});
			const rig = createServiceRig({
				machine: "t",
				service: {
					issues: { prLookup: true },
					transcripts: {
						resolve: (a) =>
							a.sessionId === "s-msg"
								? {
										source: { kind: "file", path: log },
										parse: parseClaude,
										cwd: a.cwd,
									}
								: null,
					},
				},
			});
			const svc = rig.service;
			const reg = (
				sessionId: string,
				branch: string | null = null,
				cwd = "/tmp/none",
			) =>
				svc.registry.upsert({
					harness: "claude",
					sessionId,
					pid: null,
					cwd,
					project: null,
					branch,
					tags: [],
					meta: {},
					registered: true,
				});
			const tags = (id: string) =>
				svc.registry.get(id)!.tags.filter((t) => t.startsWith("issue:"));
			try {
				const [byBranch, byMsg, byPr] = [
					reg("s-br", "fix-1378"),
					reg("s-msg", "main"),
					reg("s-pr", "feat", repo),
				];
				byPr.meta.autoPr = "5";
				await svc.issues.refresh();
				expect(tags(byBranch.id)).toEqual(["issue:1378"]);
				expect(tags(byMsg.id)).toEqual(["issue:77"]);
				expect(tags(byPr.id)).toEqual(["issue:31"]);
				const sel = parseSelector("issue=1378");
				expect(
					svc.registry
						.all()
						.map((a) => svc.registry.view(a))
						.filter((a) => matches(a, sel))
						.map((a) => a.id),
				).toEqual([byBranch.id]);

				byBranch.branch = "main";
				byMsg.tags.push("issue:500");
				await svc.issues.refresh();
				expect(tags(byBranch.id)).toEqual([]);
				expect(svc.issues.current(byMsg)).toEqual({ n: 500, source: "tag" });

				const saved: string[][] = [];
				const orig = svc.store.saveIdentity.bind(svc.store);
				svc.store.saveIdentity = (id, ident, at) => {
					saved.push(ident.tags);
					return orig(id, ident, at);
				};
				svc.registry.setIdentity(byBranch, { tagsAdd: ["role:author"] });
				expect(saved.at(-1)).toContain("role:author");
				expect(saved.at(-1)).not.toContain("issue:1378");
			} finally {
				rig.close();
			}
		}));

	test("a branch that looks like a tracker key still falls back to the GitHub issue", () =>
		withTempDir("pulsar-issues-key-", (dir) =>
			withEnv(
				{
					PULSAR_HOME: dir,
					LINEAR_API_KEY: undefined,
					JIRA_BASE_URL: undefined,
					JIRA_EMAIL: undefined,
					JIRA_API_TOKEN: undefined,
				},
				async () => {
					const repo = gitRepo();
					g(
						repo,
						"remote",
						"add",
						"origin",
						"https://github.com/acme/demo.git",
					);
					gh.set({
						prs: {},
						issues: {
							"42": { ...ISSUE, number: 42, title: "Tagged" },
							"7": { ...ISSUE, number: 7, title: "Detected" },
						},
					});
					const rig = createServiceRig({ machine: "t" });
					const svc = rig.service;
					const reg = (sessionId: string, branch: string) =>
						svc.registry.upsert({
							harness: "claude",
							sessionId,
							pid: null,
							cwd: repo,
							project: null,
							branch,
							tags: [],
							meta: {},
							registered: true,
						});
					try {
						const tagged = reg("s-cve-tag", "fix/CVE-2024-1234"),
							detected = reg("s-cve-auto", "chore/ES2022-1-target"),
							missing = reg("s-cve-missing", "release/V2-1"),
							keyed = reg("s-cve-key", "fix/CVE-2024-1234");
						tagged.tags.push("issue:42");
						detected.meta.autoIssue = "7";
						detected.meta.issueFrom = "message";
						missing.meta.autoIssue = "9";
						keyed.tags.push("issue:42", "issue:ENG-12");
						expect(await svc.issues.details(tagged.id)).toMatchObject({
							number: 42,
							source: "tag",
							issue: { title: "Tagged" },
						});
						expect(await svc.issues.details(detected.id)).toMatchObject({
							number: 7,
							source: "message",
							issue: { title: "Detected" },
						});
						expect(await svc.issues.details(missing.id)).toMatchObject({
							number: null,
							issue: null,
							source: "branch",
							message: "Configure Linear or Jira in Settings to view V2-1.",
						});
						expect(await svc.issues.details(keyed.id)).toMatchObject({
							number: null,
							issue: null,
							source: "tag",
							message: "Configure Linear or Jira in Settings to view ENG-12.",
						});
					} finally {
						rig.close();
					}
				},
			),
		));
});
