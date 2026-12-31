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

test("charset and colon escapes do not stay in the text", () => {
	expect(stripAnsi("\x1b[1mhi\x1b(B\x1b[m ok")).toBe("hi ok");
	expect(stripAnsi("\x1b[4:3mhi\x1b[0m\x1b7\x1b=\x1b[>c")).toBe("hi");
	expect(
		parseAnsi("\x1b[31;4:3mhi\x1b[4:0m\x1b(B ok\x1b[58:2::1:2:3m!"),
	).toEqual([
		{ text: "hi", fg: 1, underline: true },
		{ text: " ok", fg: 1, underline: false },
		{ text: "!", fg: 1, underline: false },
	]);
	expect(parseAnsi("\x1b[38:5:2mhi")).toEqual([{ text: "hi", fg: 2 }]);
});

test("a color stays after a carriage return", () => {
	expect(parseAnsi("\x1b[31m10%\r100% fail\x1b[0m")).toEqual([
		{ text: "100% fail", fg: 1 },
	]);
	expect(parseAnsi("\x1b[31mred\na\x1b[0m\rb\nc")).toEqual([
		{ text: "red\n", fg: 1 },
		{ text: "b\nc" },
	]);
});
