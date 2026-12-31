import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	JsonFilePreview,
	parseCsv,
} from "../src/features/files/rich-preview.tsx";
import { parseInlineFileRef } from "../src/render/file-ref.tsx";

describe("parseInlineFileRef", () => {
	test("detects workspace file paths and line numbers", () => {
		expect(parseInlineFileRef("src/auth/refresh.ts")).toEqual({
			path: "src/auth/refresh.ts",
		});
		expect(parseInlineFileRef("web/src/App.tsx:42")).toEqual({
			path: "web/src/App.tsx",
			line: 42,
		});
		expect(parseInlineFileRef("docs/README.md#L10")).toEqual({
			path: "docs/README.md",
			line: 10,
		});
		expect(parseInlineFileRef("demo.mp4")).toEqual({ path: "demo.mp4" });
	});

	test("ignores URLs, shell commands, traversal, and plain words", () => {
		expect(parseInlineFileRef("https://example.com/a.png")).toBeNull();
		expect(parseInlineFileRef("bun run test")).toBeNull();
		expect(parseInlineFileRef("../secret.ts")).toBeNull();
		expect(parseInlineFileRef("hello")).toBeNull();
		expect(parseInlineFileRef("foo(bar.ts)")).toBeNull();
	});
});

describe("parseCsv", () => {
	test("handles quoted fields, escaped quotes, CRLF, and truncation", () => {
		const res = parseCsv('a,b\r\n"hello, ""world""",2\r\n3,4\r\n', ",");
		expect(res.truncated).toBe(false);
		expect(res.rows).toEqual([
			["a", "b"],
			['hello, "world"', "2"],
			["3", "4"],
		]);
		const cut = parseCsv("h\n1\n2\n3\n", ",", 2);
		expect(cut.truncated).toBe(true);
		expect(cut.rows).toEqual([["h"], ["1"]]);
	});
});

describe("literal file content", () => {
	test("keeps a quote in the middle of a cell and the rows after it", () => {
		for (const d of [",", "\t"] as const) {
			const text = `id,size,name\n1,5" pipe,ok\n2,x,y\n`.replaceAll(",", d);
			expect(parseCsv(text, d).rows).toEqual([
				["id", "size", "name"],
				["1", '5" pipe', "ok"],
				["2", "x", "y"],
			]);
		}
		expect(parseCsv('a, "b, c"\n').rows).toEqual([["a", " b, c"]]);
	});

	test("shows JSON numbers and repeated keys as the file has them", () => {
		const html = (text: string) =>
			renderToStaticMarkup(createElement(JsonFilePreview, { text }))
				.replace(/<[^>]+>/g, "")
				.replaceAll("&quot;", '"');
		const shown = html(
			'{"id":1234567890123456789,"n":1.0,"id":2,"a":[],"o":{ },"l":[1,{"k":"x, {y}: \\"z"}]}',
		);
		expect(shown).toContain('"id": 1234567890123456789,');
		expect(shown).toContain('"n": 1.0,\n  "id": 2,\n  "a": [],\n  "o": {},');
		expect(shown).toContain(
			'[\n    1,\n    {\n      "k": "x, {y}: \\"z"\n    }\n  ]',
		);
		expect(html("{bad")).toBe("");
	});
});
