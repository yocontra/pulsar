import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import {
	changedFile,
	FileRefAgent,
	filePath,
	isFileHref,
	resolvePath,
} from "../src/session/file-ref.tsx";
import { components, rehypePlugins } from "../src/session/streamdown.tsx";

const render = (md: string) =>
	renderToStaticMarkup(
		<Streamdown
			mode="static"
			rehypePlugins={rehypePlugins}
			components={components}
			linkSafety={{ enabled: false }}
		>
			{md}
		</Streamdown>,
	);

describe("transcript & file links", () => {
	test("safe external links keep hrefs; unsafe schemes and anchors stay plain; file refs become buttons", () => {
		for (const u of [
			"https://ok.example/",
			"http://ok.example/",
			"mailto:a@b.c",
		])
			expect(
				render(`[l](${u}) <a href="${u}">r</a>`).match(/href="[^"]*"/g),
			).toEqual([`href="${u}"`, `href="${u}"`]);
		for (const u of [
			"irc://x/y",
			"ircs://x",
			"xmpp:a@b",
			"javascript:alert(1)",
			"blob:http://localhost/abc",
			"tel:1",
		])
			expect(
				render(`[l](${u}) <a href="${u}">r</a>`).match(/href="[^"]*"/g),
			).toBeNull();
		const encoded = renderToStaticMarkup(
			<FileRefAgent.Provider value={{ id: "child", cwd: "/work" }}>
				<Streamdown
					mode="static"
					rehypePlugins={rehypePlugins}
					components={components}
				>
					{"[source](file:///work/result%23v%2520.ts#L17-L19)"}
				</Streamdown>
			</FileRefAgent.Provider>,
		);
		expect(encoded).toContain('title="Open result#v%20.ts at line 17"');
		for (const u of [
			"/Users/me/x/compare.html",
			"./docs/a.md",
			"../b.ts",
			"src/c.ts",
			"file:///tmp/a%20b.txt",
		]) {
			const out = render(`[f](${u})`);
			expect(out).not.toContain("<a");
			expect(out).toContain('class="file-ref"');
		}
		expect(render("[s](#usage)")).not.toMatch(/<a|file-ref/);
	});

	test("isFileHref, filePath, resolvePath, and changedFile", () => {
		for (const u of ["/a/b", "./a", "file:///a"])
			expect(isFileHref(u)).toBe(true);
		for (const u of [
			"https://x.dev/a",
			"mailto:a@b.c",
			"//cdn.example/x",
			"#top",
		])
			expect(isFileHref(u)).toBe(false);
		expect([
			filePath("file:///tmp/a%20b.txt"),
			filePath("/a/b.ts#L10"),
			filePath("./x%20y.md?raw"),
		]).toEqual(["/tmp/a b.txt", "/a/b.ts", "./x y.md"]);
		expect([
			resolvePath("./a.ts", "/w/repo"),
			resolvePath("../b.ts", "/w/repo/sub"),
			resolvePath("/abs", "/w"),
			resolvePath("rel", null),
		]).toEqual(["/w/repo/a.ts", "/w/repo/b.ts", "/abs", "rel"]);
		const sum = {
			root: "/w/repo",
			files: [{ path: "src/a.ts" }],
		} as Parameters<typeof changedFile>[1];
		expect([
			changedFile("/w/repo/src/a.ts", sum),
			changedFile("/w/repo/src/b.ts", sum),
			changedFile("/w/repo-other/src/a.ts", sum),
			changedFile("/w/repo/src/a.ts", undefined),
		]).toEqual(["src/a.ts", null, null, null]);
	});
});
