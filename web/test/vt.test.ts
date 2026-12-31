import { describe, expect, test } from "bun:test";
import { cssColor, VtScreen } from "../src/terminal/vt.ts";

describe("VtScreen", () => {
	test("handles CR, LF, backspace, tab stops, and auto-wrap", () => {
		const vt = new VtScreen(20, 6);
		vt.write("hello\r\nworld");
		expect(vt.plainText()).toBe("hello\nworld");

		// Carriage return overwrites line (progress bar behavior).
		vt.write("\r10%\r100%");
		expect(vt.plainText()).toBe("hello\n100%d");

		// Backspace overwrites previous char.
		vt.write("\r\nabcd\b\bXY");
		expect(vt.plainText()).toBe("hello\n100%d\nabXY");

		// Tab stops at multiples of 8.
		vt.write("\r\na\tb");
		expect(vt.plainText()).toBe("hello\n100%d\nabXY\na       b");

		// Auto-wrap at column 20.
		const wrap = new VtScreen(20, 5);
		wrap.write("12345678901234567890AB");
		expect(wrap.plainText()).toBe("12345678901234567890\nAB");
	});

	test("handles CSI cursor movement and save/restore", () => {
		const vt = new VtScreen(30, 8);
		vt.write("line1\r\nline2\r\nline3");
		vt.write("\x1b[1;1HHEADER");
		vt.write("\x1b[2B\x1b[3GREST");
		expect(vt.plainText()).toBe("HEADER\nline2\nliREST");

		// ESC 7 / ESC 8 save and restore cursor.
		vt.write("\x1b[2;2H\x1b7\x1b[4;10HX\x1b8Y");
		const lines = vt.plainText().split("\n");
		expect(lines[1]?.[1]).toBe("Y");
		expect(lines[3]?.[9]).toBe("X");

		// CSI s / CSI u save and restore.
		vt.write("\x1b[2;6H\x1b[s\x1b[4;1HZ\x1b[u!");
		const lines2 = vt.plainText().split("\n");
		expect(lines2[1]?.[5]).toBe("!");
		expect(lines2[3]?.[0]).toBe("Z");
	});

	test("handles erase display (J), erase line (K), ECH (X), ICH (@), DCH (P), IL (L), DL (M)", () => {
		const vt = new VtScreen(20, 5);
		vt.write("abcdef\r\n123456\r\nzzzzzz");
		// EL mode 0: erase from cursor to end of line.
		vt.write("\x1b[2;4H\x1b[0K");
		expect(vt.plainText()).toBe("abcdef\n123\nzzzzzz");

		// EL mode 1: erase from start of line through cursor.
		vt.write("\x1b[1;3H\x1b[1K");
		expect(vt.plainText()).toBe("   def\n123\nzzzzzz");

		// DCH (P) and ICH (@).
		vt.write("\x1b[1;4H\x1b[1P");
		expect(vt.plainText().split("\n")[0]).toBe("   ef");
		vt.write("\x1b[1;4H\x1b[2@AB");
		expect(vt.plainText().split("\n")[0]).toBe("   ABef");

		// ED mode 0: erase from cursor downward.
		vt.write("\x1b[2;2H\x1b[0J");
		expect(vt.plainText()).toBe("   ABef\n1");

		// IL (L) and DL (M).
		const ed = new VtScreen(20, 5);
		ed.write("r1\r\nr2\r\nr3\r\nr4");
		ed.write("\x1b[2;1H\x1b[1LNEW");
		expect(ed.plainText()).toBe("r1\nNEW\nr2\nr3\nr4");
		ed.write("\x1b[2;1H\x1b[1M");
		expect(ed.plainText()).toBe("r1\nr2\nr3\nr4");
	});

	test("handles DECSTBM scroll regions while preserving fixed header and footer", () => {
		const vt = new VtScreen(20, 5);
		vt.write("\x1b[1;1H== HEADER ==");
		vt.write("\x1b[5;1H== FOOTER ==");
		vt.write("\x1b[2;4r");
		vt.write("\x1b[2;1Ha\r\nb\r\nc\r\nd");
		expect(vt.plainText()).toBe("== HEADER ==\nb\nc\nd\n== FOOTER ==");
	});

	test("handles alternate screen buffer (?1049h / ?1049l) restoring main screen and scrollback", () => {
		const vt = new VtScreen(25, 5);
		vt.write("s1\r\ns2\r\ns3\r\ns4\r\ns5\r\nprompt$ ");
		expect(vt.inAltScreen).toBe(false);

		vt.write("\x1b[?1049h\x1b[2;5HALT TUI");
		expect(vt.inAltScreen).toBe(true);
		expect(vt.plainText()).toBe("\n    ALT TUI");

		vt.write("\x1b[?1049l");
		expect(vt.inAltScreen).toBe(false);
		expect(vt.plainText()).toBe("s1\ns2\ns3\ns4\ns5\nprompt$");
		expect(vt.cursorCol).toBe(8);
	});

	test("handles SGR 16-color, attributes, 256-color, truecolor, and inverse", () => {
		const vt = new VtScreen(40, 5);
		vt.write(
			"\x1b[32;1mhi\x1b[0m \x1b[38;5;196mred\x1b[0m \x1b[38;2;0;255;0mgrn\x1b[0m \x1b[7minv\x1b[27m",
		);
		const line = vt.renderLines(false)[0]!;
		const hi = line.spans.find((s) => s.text === "hi");
		const red = line.spans.find((s) => s.text === "red");
		const grn = line.spans.find((s) => s.text === "grn");
		const inv = line.spans.find((s) => s.text === "inv");

		expect(hi).toMatchObject({ fg: 2, bold: true });
		expect(cssColor(red?.fg)).toBe("#ff0000");
		expect(cssColor(grn?.fg)).toBe("#00ff00");
		expect(cssColor(hi?.fg)).toBeUndefined();
		expect(inv?.inverse).toBe(true);
	});

	test("parses and strips OSC titles (BEL and ST) and replies to DSR 6n", () => {
		const replies: string[] = [];
		const vt = new VtScreen(30, 8, { onReply: (seq) => replies.push(seq) });
		vt.write("\x1b]2;zsh — pulsar\x07ready\x1b]0;new-title\x1b\\!");
		expect(vt.title).toBe("new-title");
		expect(vt.plainText()).toBe("ready!");

		vt.write("\x1b[3;7H\x1b[6n");
		expect(replies).toEqual(["\x1b[3;7R"]);
	});

	test("handles escape sequences split across chunk boundaries", () => {
		const vt = new VtScreen(30, 5);
		vt.write("ok \x1b");
		vt.write("[32mgreen");
		vt.write("\x1b[0m");
		vt.write("\x1b]2;split-");
		vt.write("title\x07 done");
		expect(vt.title).toBe("split-title");
		expect(vt.plainText()).toBe("ok green done");
		const green = vt
			.renderLines(false)[0]!
			.spans.find((s) => s.text === "green");
		expect(green?.fg).toBe(2);
	});

	test("places cursor span at active position during mid-line edit and hides when ?25l", () => {
		const vt = new VtScreen(30, 5);
		vt.write("echo abc\x1b[2D");
		const line = vt.renderLines(true)[0]!;
		const cursorSpan = line.spans.find((s) => s.cursor);
		expect(cursorSpan?.text).toBe("b");
		expect(line.spans.map((s) => s.text).join("")).toBe("echo abc");

		vt.write("\x1b[?25l");
		const hiddenCursor = vt.renderLines(true)[0]!.spans.find((s) => s.cursor);
		expect(hiddenCursor).toBeUndefined();
	});

	test("shrink resize keeps active lines visible instead of slicing to empty bottom rows", () => {
		const vt = new VtScreen(40, 24);
		vt.write("$ echo hi\r\nhi\r\n$ ");
		vt.resize(40, 8);
		expect(vt.plainText()).toBe("$ echo hi\nhi\n$");
		expect(vt.cursorRow).toBe(2);
	});

	test("scrollback lines keep their id and spans when old lines drop off the top", () => {
		const vt = new VtScreen(40, 5, { maxScrollback: 20 });
		for (let i = 0; i < 60; i++) vt.write(`line ${i}\r\n`);
		const text = (l: { spans: { text: string }[] }) =>
			l.spans.map((s) => s.text).join("");
		const before = new Map(vt.renderLines(true).map((l) => [text(l), l]));
		vt.write("next\r\nlast\r\n");
		const after = vt.renderLines(true);
		expect(text(after[0]!)).toBe("line 38");
		expect(after.map((l) => l.id)).toEqual(after.map((_, i) => 38 + i));
		for (const line of after.slice(0, 18)) {
			const old = before.get(text(line))!;
			expect(line.id).toBe(old.id);
			expect(line.spans).toBe(old.spans);
		}
		// A row on the screen can still change.
		vt.write("\x1b[2Aedited");
		expect(vt.renderLines(false).map(text)).toContain("edited");

		vt.resize(40, 10);
		vt.resize(40, 5);
		vt.write("a\r\nb\r\nc\r\nd\r\n");
		const ids = vt.renderLines(true).map((l) => l.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

test("ignores the kitty keyboard pop sequence", () => {
	const vt = new VtScreen(20, 5);
	vt.write("one\r\ntwo\r\nthree\x1b[<uX\x1b[<1uY");
	expect(vt.plainText()).toBe("one\ntwo\nthreeXY");
});

test("repeats the last character for REP and only for a character", () => {
	const vt = new VtScreen(20, 5);
	vt.write("-\x1b[9b|\r\nx\x1b[1m\x1b[4by");
	expect(vt.plainText()).toBe("----------|\nxy");
	vt.write("\x1b[2J\x1b[Hz\x1b[99999999b");
	expect(vt.plainText().replaceAll("\n", "")).toMatch(/^z+$/);
});

test("extended underline codes keep the other attributes", () => {
	const style = (sgr: string) => {
		const vt = new VtScreen(20, 5);
		vt.write(`\x1b[1;31m\x1b[${sgr}mx`);
		return vt.renderLines(false)[0]!.spans[0]!;
	};
	const red = { text: "x", fg: 1, bold: true };
	expect(style("4:3")).toEqual({ ...red, underline: true });
	expect(style("4;4:0")).toEqual(red);
	for (const sgr of ["58:2::255:0:0", "58:5:4", "58;2;0;5;7", "58;5;7"])
		expect(style(sgr)).toEqual(red);
});

describe("long control strings that arrive in parts", () => {
	const long = "A".repeat(600);
	for (const [name, chunks] of [
		["OSC with BEL", [`\x1b]52;c;${long}`, "BBB\x07"]],
		["OSC with ST", [`\x1b]52;c;${long}`, "BBB\x1b", "\\"]],
		["OSC in small parts", [...`\x1b]52;c;${long}\x07`]],
		["DCS", [`\x1bPq${long}`, "B\x07B", "BB\x1b\\"]],
		["APC", [`\x1b_G${long}\x1b`, "\\"]],
		["a cancelled OSC", [`\x1b]52;c;${long}`, "BB\x18"]],
		["an OSC that another sequence ends", [`\x1b]52;c;${long}`, "B\x1b[1m"]],
	] as const)
		test(name, () => {
			const vt = new VtScreen(20, 5);
			vt.write("before ");
			for (const c of chunks) vt.write(c);
			vt.write("after");
			expect(vt.plainText()).toBe("before after");
		});
});

test("erased cells keep the background color", () => {
	const bar = (seq: string) => {
		const vt = new VtScreen(20, 5);
		vt.write(`\x1b[1;44mhi${seq}`);
		return { vt, lines: vt.renderLines(false).map((l) => l.spans) };
	};
	const width = (spans: { text: string; bg?: number }[]) =>
		spans.filter((s) => s.bg === 4).reduce((n, s) => n + s.text.length, 0);
	for (const seq of [
		"\x1b[K",
		"\x1b[2K",
		"\x1b[J",
		"\x1b[18X",
		"\x1b[1G\x1b[18@",
	])
		expect(width(bar(seq).lines[0]!), seq).toBe(20);
	expect(width(bar("\x1b[2D\x1b[P").lines[0]!)).toBe(2);
	expect(bar("\x1b[2J").lines.map(width)).toEqual([20, 20, 20, 20, 20]);
	expect(width(bar("\x1b[5;1H\n").lines.at(-1)!)).toBe(20);
	expect(width(bar("\x1b[H\x1b[L").lines[0]!)).toBe(20);
	// The color is not text: a copy has no spaces for it.
	expect(bar("\x1b[K").vt.plainText()).toBe("hi");
	// Bold is not kept, and a reset gives the normal background again.
	expect(bar("\x1b[K").lines[0]!.at(-1)).toEqual({
		text: " ".repeat(18),
		bg: 4,
	});
	expect(width(bar("\x1b[0m\x1b[K").lines[0]!)).toBe(2);
});

describe("wide and combining characters", () => {
	const screen = (s: string, rows = 5) => {
		const vt = new VtScreen(20, rows);
		vt.write(s);
		return vt;
	};
	test("a wide character takes two columns", () => {
		expect(screen("你好\x1b[5GX").plainText()).toBe("你好X");
		expect(screen("👍\x1b[3GX한\x1b[6GY").plainText()).toBe("👍X한Y");
		expect(screen("你好").cursorCol).toBe(4);
		// A symbol with text style stays narrow.
		expect(screen("✓→é│").cursorCol).toBe(4);
	});
	test("a wide character does not split at the last column", () => {
		expect(screen(`${"a".repeat(19)}你b`).plainText()).toBe(
			`${"a".repeat(19)}\n你b`,
		);
		expect(screen(`${"a".repeat(18)}你b`).plainText()).toBe(
			`${"a".repeat(18)}你\nb`,
		);
	});
	test("a combining mark joins the character before it", () => {
		expect(screen("e\u0301X\x1b[2G|").plainText()).toBe("e\u0301|");
		expect(screen("好\u0301x").plainText()).toBe("好\u0301x");
		expect(screen(`${"a".repeat(20)}\u0301b`).plainText()).toBe(
			`${"a".repeat(20)}\u0301\nb`,
		);
		expect(screen("\u0301a").plainText()).toBe("a");
	});
	test("half of a wide character never stays", () => {
		expect(screen("你好\b\b \b\b").plainText()).toBe("你");
		expect(screen("你好\x1b[2GX").plainText()).toBe(" X好");
		expect(screen("你好\x1b[1GX").plainText()).toBe("X 好");
		expect(screen("a你\x1b[1G好").plainText()).toBe("好");
		expect(screen("你好c\x1b[2G\x1b[P").plainText()).toBe(" 好c");
		expect(screen("你好c\x1b[2G\x1b[X").plainText()).toBe("  好c");
		expect(screen("你好c\x1b[4G\x1b[K").plainText()).toBe("你");
		const vt = new VtScreen(22, 5);
		vt.write(`${"a".repeat(19)}你`);
		vt.resize(20, 5);
		expect(vt.plainText()).toBe("a".repeat(19));
	});
	test("the renderer gets each wide character apart, with its cursor", () => {
		const spans = (s: string) => screen(s).renderLines(true)[0]!.spans;
		expect(spans("a你好b")).toEqual([
			{ text: "a" },
			{ text: "你", wide: true },
			{ text: "好", wide: true },
			{ text: "b" },
			{ text: " ", cursor: true },
		]);
		expect(spans("你好\b")).toEqual([
			{ text: "你", wide: true },
			{ text: "好", wide: true, cursor: true },
		]);
	});
});

test("answers a device attributes query", () => {
	const replies: string[] = [];
	const vt = new VtScreen(20, 5, { onReply: (s) => replies.push(s) });
	vt.write("\x1b[c\x1b[0c\x1b[>c\x1b[1c\x1b[6n");
	expect(replies).toEqual(["\x1b[?1;2c", "\x1b[?1;2c", "\x1b[1;1R"]);
});
