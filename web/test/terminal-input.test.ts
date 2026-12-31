import { expect, test } from "bun:test";
import { pasteBytes } from "../src/terminal/input.ts";

test("a bracketed paste cannot end itself", () => {
	expect(pasteBytes("a\x1b[201~\nrm x\n", true)).toBe(
		"\x1b[200~a[201~\nrm x\n\x1b[201~",
	);
	const nested = pasteBytes("\x1b[20\x1b[201~1~\x9b201~x", true);
	expect(nested.indexOf("\x1b[201~")).toBe(nested.length - 6);
	expect(nested).not.toContain("\x9b");
	expect(pasteBytes("a\nb", false)).toBe("a\nb");
});
