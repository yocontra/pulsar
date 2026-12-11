import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fileRoute, insideFolder } from "../src/lib/file-links.ts";
import { hrefFor, parseHash, registerPageName } from "../src/lib/hash.ts";
import { FileRef, FileRefAgent } from "../src/session/file-ref.tsx";

describe("file links & FileRef", () => {
	test("fileRoute round-trips, insideFolder resolves paths, FileRef chooses open vs copy", () => {
		try {
			registerPageName("file");
		} catch {}
		expect(hrefFor(fileRoute("claude:x", "src/a.ts", 3))).toBe(
			"#/file/claude%3Ax?path=src%2Fa.ts&line=3",
		);
		for (const [id, path, line] of [
			["m1/claude:abc", "a/b c.ts", 3],
			["claude:x", "", undefined],
			["m1/claude:x/sub:y", "out/qa/report.html", undefined],
		] as const) {
			const r = fileRoute(id, path, line);
			expect(parseHash(hrefFor(r))).toEqual(r);
		}

		expect(insideFolder("/w/repo/out/qa/x.html", "/w/repo")).toBe(
			"out/qa/x.html",
		);
		expect(insideFolder("/w/repo/./a/../b.ts", "/w/repo/")).toBe("b.ts");
		expect(insideFolder("/w/repo", "/w/repo")).toBe("");
		expect(insideFolder("~/p/app/a.ts", "~/p/app")).toBe("a.ts");
		for (const [p, cwd] of [
			["/w/repo-old/a.ts", "/w/repo"],
			["/w/repo/../x", "/w/repo"],
			["/etc/hosts", "~/p/app"],
			["a.ts", "/w/repo"],
			["/w/repo/a.ts", null],
		] as const)
			expect(insideFolder(p, cwd)).toBeNull();

		const title = (path: string, agent = { id: "a1", cwd: "/w/repo" }) =>
			/title="([^"]*)"/.exec(
				renderToStaticMarkup(
					<FileRefAgent.Provider value={agent}>
						<FileRef path={path}>f</FileRef>
					</FileRefAgent.Provider>,
				),
			)?.[1];
		expect([
			title("/w/repo/out/report.html"),
			title("./src/a.ts"),
			title("/tmp/run.log"),
			title("../other/x"),
		]).toEqual([
			"Open out/report.html",
			"Open src/a.ts",
			"Copy /tmp/run.log",
			"Copy /w/other/x",
		]);
		expect(
			/title="([^"]*)"/.exec(
				renderToStaticMarkup(<FileRef path="src/a.ts" />),
			)?.[1],
		).toBe("Copy src/a.ts");
	});
});
