import { describe, expect, test } from "bun:test";
import {
	MAX_DEEPLINK_PROMPT,
	parsePromptDeepLink,
	sanitizeDeepLinkPrompt,
	stripDeepLinkUrl,
} from "../src/lib/deeplink.ts";

describe("M8 safe non-auto-executing prompt deep links", () => {
	test("sanitizes, parses broadcast/agent/new targets, and strips sensitive params", () => {
		expect(sanitizeDeepLinkPrompt(null)).toBeNull();
		expect(sanitizeDeepLinkPrompt("   \n\t  ")).toBeNull();
		expect(sanitizeDeepLinkPrompt("hi\0there")).toBe("hithere");
		expect(
			sanitizeDeepLinkPrompt("x".repeat(MAX_DEEPLINK_PROMPT + 250))?.length,
		).toBe(MAX_DEEPLINK_PROMPT);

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
		expect(
			stripDeepLinkUrl(
				"https://pulsar.local/?prompt=hi&agent=a1&keep=yes#/a/a1?prompt=hi&tab=files",
			),
		).toBe("/?keep=yes#/a/a1?tab=files");

		// "?" is legal in a fragment, and browsers do not encode it.
		const link = "#/a/a1?prompt=Is%20CI%20green?%20If%20not,%20fix&tab=files";
		expect(parsePromptDeepLink("", link)?.prompt).toBe(
			"Is CI green? If not, fix",
		);
		expect(stripDeepLinkUrl(`https://pulsar.local/${link}`)).toBe(
			"/#/a/a1?tab=files",
		);
	});
});
