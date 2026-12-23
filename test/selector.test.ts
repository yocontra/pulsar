import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { matches, parseSelector } from "../src/selector.ts";
import type { PublicAgent } from "../src/types.ts";
import { newer } from "../src/version-skew.ts";

const agent = (over: Partial<PublicAgent>): PublicAgent => ({
	id: "claude:1",
	name: "claude@apparish",
	harness: "claude",
	sessionId: "1",
	pid: 1,
	cwd: "/x/apparish",
	project: "apparish",
	branch: "main",
	tags: ["harness:claude", "project:apparish", "branch:main"],
	status: "idle",
	model: null,
	activity: null,
	inbound: "accept",
	registered: true,
	reach: "push",
	lastSeen: 0,
	createdAt: 0,
	...over,
});

describe("selectors, semver, and release versions", () => {
	test("parseSelector and matches cover fields, self-tags, prefixes, text/numbers, and OR", () => {
		expect(parseSelector("")).toEqual({ kind: "all" });
		expect(parseSelector(" * ")).toEqual({ kind: "all" });
		expect(parseSelector("@codex@api")).toEqual({
			kind: "name",
			value: "codex@api",
		});
		expect(parseSelector("machine=a|b")).toEqual({
			kind: "terms",
			terms: [{ key: "machine", value: "a|b" }],
		});
		expect(parseSelector("project=apparish harness=codex")).toEqual({
			kind: "terms",
			terms: [
				{ key: "project", value: "apparish" },
				{ key: "harness", value: "codex" },
			],
		});

		const a = agent({
			tags: ["harness:claude", "project:apparish", "workstream:auth"],
		});
		for (const [sel, want] of [
			["project=apparish", true],
			["project=other", false],
			["harness=claude status=idle", true],
			["harness=claude status=busy", false],
			["workstream=auth", true],
			["workstream=billing", false],
			["project=APP*", true],
			["claude@apparish", true],
			["claude:1", true],
			["*", true],
		] as const)
			expect(matches(a, parseSelector(sel)), sel).toBe(want);
		expect(
			matches(agent({ tags: ["reviewer"] }), parseSelector("reviewer")),
		).toBe(true);

		const author = agent({
			name: "codex@apparish",
			model: "gpt-5.5",
			branch: "fix-1378",
			activity: "fixing issue #1378",
			tags: [
				"harness:codex",
				"project:apparish",
				"branch:fix-1378",
				"pr:1402",
				"role:author",
				"issue:1378",
				"model:gpt-5.5",
			],
		});
		const reviewer = agent({
			name: "reviewer-7",
			model: "claude-fable-5-2",
			activity: "reviewing PR #1402",
			tags: [
				"harness:claude",
				"project:apparish",
				"pr:1402",
				"role:reviewer",
				"model:claude-fable-5-2",
			],
		});
		const pick = (s: string) =>
			[author, reviewer]
				.filter((x) => matches(x, parseSelector(s)))
				.map((x) => x.name);
		expect(pick("model=fable")).toEqual(["reviewer-7"]);
		expect(pick("model=gpt-5*")).toEqual(["codex@apparish"]);
		expect(pick("pr=1402 role=reviewer")).toEqual(["reviewer-7"]);
		expect(pick("pr=1402 role=author")).toEqual(["codex@apparish"]);
		expect(pick("branch=fix-1378")).toEqual(["codex@apparish"]);
		expect(pick("~1402")).toEqual(["codex@apparish", "reviewer-7"]);
		expect(pick("#1378")).toEqual(["codex@apparish"]);
		expect(pick("activity=reviewing")).toEqual(["reviewer-7"]);

		const studio = agent({
			id: "claude:s",
			machine: "studio",
			project: "apparish",
			tags: ["harness:claude", "project:apparish", "machine:studio", "pr:1402"],
		});
		const desk = agent({
			id: "codex:d",
			harness: "codex",
			machine: "desk",
			project: "billing",
			tags: ["harness:codex", "project:billing", "machine:desk", "pr:77"],
		});
		const pickId = (s: string) =>
			[studio, desk]
				.filter((x) => matches(x, parseSelector(s)))
				.map((x) => x.id);
		expect(pickId("machine=studio|desk")).toEqual(["claude:s", "codex:d"]);
		expect(pickId("project=billing|other")).toEqual(["codex:d"]);
		expect(pickId("harness=claude|codex project=apparish")).toEqual([
			"claude:s",
		]);
		expect(pickId("machine=nope|none")).toEqual([]);
		expect(pickId("pr=1402|77")).toEqual(["claude:s", "codex:d"]);
		expect(pickId("project=app*|bill*")).toEqual(["claude:s", "codex:d"]);
		const tagOnly = agent({ tags: ["machine:studio"] });
		expect(matches(tagOnly, parseSelector("machine=studio"))).toBe(true);
		expect(matches(tagOnly, parseSelector("machine=desk"))).toBe(false);
	});

	test("semver ordering and release metadata versions match", () => {
		expect(newer("1.0.1", "1.0.0")).toBe(true);
		expect(newer("0.2.0", "1.0.0")).toBe(false);
		expect(newer("1.0.0", "1.0.0-rc.1")).toBe(true);
		expect(newer("1.0.0-rc.1", "1.0.0")).toBe(false);
		expect(newer("1.0.0", "1.0.0")).toBe(false);

		const read = (p: string) =>
			JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
		const version = read("package.json").version;
		expect(read(".claude-plugin/plugin.json").version).toBe(version);
		expect(read(".claude-plugin/marketplace.json").plugins[0].version).toBe(
			version,
		);
		expect(read("server.json").version).toBe(version);
		expect(read("server.json").packages[0].version).toBe(version);
	});
});
