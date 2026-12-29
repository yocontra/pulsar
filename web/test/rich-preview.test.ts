import { describe, expect, test } from "bun:test";
import { parseCsv } from "../src/features/files/rich-preview.tsx";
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
