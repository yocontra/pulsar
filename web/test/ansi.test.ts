import { expect, test } from "bun:test";
import { parseAnsi, stripAnsi } from "../src/render/ansi.ts";

test("a line that ends in CR CR LF keeps its text", () => {
	expect(stripAnsi("\x1b[1mfoo\x1b[0m\r\r\nbar")).toBe("foo\nbar");
	expect(parseAnsi("\x1b[1mfoo\x1b[0m\r\r\nbar")).toEqual([
		{ text: "foo", bold: true },
		{ text: "\nbar" },
	]);
	expect(stripAnsi("10%\r100%\r\r\n")).toBe("100%\n");
});
