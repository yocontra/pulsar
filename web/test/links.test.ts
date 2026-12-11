import { describe, expect, test } from "bun:test";
import { branchLink, linkPrs, prLink, repoLink } from "../src/lib/links.ts";

describe("links & PR linking", () => {
	const gh = "https://github.com/acme/app";
	const gl = "https://gitlab.com/acme/platform/billing";

	test("GitHub, GitLab, branch encoding, bad inputs, and PR auto-linking", () => {
		expect(repoLink(gh)).toBe(gh);
		expect([
			prLink(gh, "1402"),
			prLink(gh, 7),
			prLink(`${gh}/`, "1"),
			prLink("https://git.acme.dev/a/b", "3"),
		]).toEqual([
			`${gh}/pull/1402`,
			`${gh}/pull/7`,
			`${gh}/pull/1`,
			"https://git.acme.dev/a/b/pull/3",
		]);
		expect(branchLink(gh, "feat/billing")).toBe(`${gh}/tree/feat%2Fbilling`);
		expect([
			prLink(gl, "12"),
			branchLink(gl, "main"),
			prLink("https://gitlab.corp.example/g/r", "1"),
			branchLink("https://gitlab-ee.corp.example/g/r", "x"),
		]).toEqual([
			`${gl}/-/merge_requests/12`,
			`${gl}/-/tree/main`,
			"https://gitlab.corp.example/g/r/-/merge_requests/1",
			"https://gitlab-ee.corp.example/g/r/-/tree/x",
		]);
		expect(branchLink(gh, "fix/<script>x</script>")).toBe(
			`${gh}/tree/fix%2F%3Cscript%3Ex%3C%2Fscript%3E`,
		);
		expect(branchLink(gh, "../../evil")).toBe(`${gh}/tree/..%2F..%2Fevil`);
		expect(branchLink(gh, "a#b?c")).toBe(`${gh}/tree/a%23b%3Fc`);

		for (const bad of [
			null,
			undefined,
			"",
			"javascript:alert(1)",
			"data:text/html,x",
			"ftp://h.example/a/b",
			"https://user:tok@github.com/a/b",
			"not a url",
		])
			expect([
				repoLink(bad),
				prLink(bad, "1"),
				branchLink(bad, "main"),
			]).toEqual([null, null, null]);
		for (const bad of [null, "", "12abc", "../1"])
			expect(prLink(gh, bad)).toBeNull();
		expect([branchLink(gh, ""), branchLink(gh, null)]).toEqual([null, null]);

		const repo = "https://github.com/acme/apparish";
		expect(linkPrs("Opened PR #1402, then (#12).", repo)).toBe(
			`Opened PR [#1402](${repo}/pull/1402), then ([#12](${repo}/pull/12)).`,
		);
		expect(linkPrs("#7 is first", repo)).toBe(`[#7](${repo}/pull/7) is first`);
		expect(linkPrs("MR #3", "https://gitlab.com/g/p")).toBe(
			"MR [#3](https://gitlab.com/g/p/-/merge_requests/3)",
		);
		for (const s of [
			"run `gh pr view #1402`",
			"```\nfix #1402\n```",
			"see [PR #12](https://example.com/x)",
			"https://github.com/acme/apparish/pull/9#issuecomment-1",
			"color #fff and issue#12",
			"C# 12",
		])
			expect(linkPrs(s, repo)).toBe(s);
		expect([
			linkPrs("PR #1402", null),
			linkPrs("PR #1402", "file:///repo"),
		]).toEqual(["PR #1402", "PR #1402"]);
	});
});
