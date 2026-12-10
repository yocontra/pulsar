import { describe, expect, test } from "bun:test";
import {
	MAX_DEEPLINK_PROMPT,
	parsePromptDeepLink,
	sanitizeDeepLinkPrompt,
	stripDeepLinkUrl,
} from "../src/lib/deeplink.ts";

describe("M8 safe non-auto-executing prompt deep links", () => {
	test("sanitizes NUL bytes, rejects empty prompts, and caps length", () => {
		expect(sanitizeDeepLinkPrompt(null)).toBeNull();
		expect(sanitizeDeepLinkPrompt("   \n\t  ")).toBeNull();
		expect(sanitizeDeepLinkPrompt("hi\0there")).toBe("hithere");
		const huge = "x".repeat(MAX_DEEPLINK_PROMPT + 250);
		expect(sanitizeDeepLinkPrompt(huge)?.length).toBe(MAX_DEEPLINK_PROMPT);
	});

	test("parses broadcast, agent, hash-agent, and new-agent draft targets", () => {
		expect(parsePromptDeepLink("?prompt=Check%20status", "")).toEqual({
			kind: "selector",
			selector: "*",
			key: "selector:*",
			prompt: "Check status",
		});

		expect(
			parsePromptDeepLink("?prompt=Inspect+logs&to=project:api", ""),
		).toEqual({
			kind: "selector",
			selector: "project:api",
			key: "selector:project:api",
			prompt: "Inspect logs",
		});

		expect(
			parsePromptDeepLink("?prompt=Review+diff&agent=studio:codex-1", ""),
		).toEqual({
			kind: "agent",
			agentId: "studio:codex-1",
			key: "agent:studio:codex-1",
			prompt: "Review diff",
		});

		expect(
			parsePromptDeepLink("", "#/a/studio%3Acodex-1?prompt=Resume%20work"),
		).toEqual({
			kind: "agent",
			agentId: "studio:codex-1",
			key: "agent:studio:codex-1",
			prompt: "Resume work",
		});

		expect(
			parsePromptDeepLink(
				"?prompt=Fix+CI&new=1&project=pulsar&machine=studio&workspace=worktree",
				"",
			),
		).toEqual({
			kind: "new",
			prompt: "Fix CI",
			project: "pulsar",
			machine: "studio",
			workspace: "worktree",
		});
	});

	test("strips sensitive deep-link query params while preserving unrelated route params", () => {
		expect(
			stripDeepLinkUrl(
				"https://pulsar.local/?prompt=hi&agent=a1&keep=yes#/a/a1?prompt=hi&tab=files",
			),
		).toBe("/?keep=yes#/a/a1?tab=files");
	});
});
