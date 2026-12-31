import { expect, test } from "bun:test";
import {
	altBytes,
	inputChunks,
	pasteBytes,
	resizeSender,
} from "../src/terminal/input.ts";

test("a bracketed paste cannot end itself", () => {
	expect(pasteBytes("a\x1b[201~\nrm x\n", true)).toBe(
		"\x1b[200~a[201~\nrm x\n\x1b[201~",
	);
	const nested = pasteBytes("\x1b[20\x1b[201~1~\x9b201~x", true);
	expect(nested.indexOf("\x1b[201~")).toBe(nested.length - 6);
	expect(nested).not.toContain("\x9b");
	expect(pasteBytes("a\nb", false)).toBe("a\nb");
});

test("long input goes in parts that the daemon accepts", () => {
	const bytes = (s: string) => new TextEncoder().encode(s).length;
	for (const text of [
		"a".repeat(40_000),
		`a${"é".repeat(20_000)}`,
		`ab${"👍".repeat(10_000)}你`,
	]) {
		const parts = inputChunks(text);
		expect(parts.join("")).toBe(text);
		for (const p of parts) {
			expect(bytes(p)).toBeLessThanOrEqual(16_384);
			expect(new TextDecoder().decode(new TextEncoder().encode(p))).toBe(p);
		}
		expect(parts.length).toBe(Math.ceil(bytes(text) / 16_384));
	}
	expect(inputChunks("ls\r")).toEqual(["ls\r"]);
});

test("Option types its character on a Mac, and Alt is Meta elsewhere", () => {
	for (const key of ["@", "|", "[", "{", "~", "∫"])
		expect(altBytes(key, true)).toBe(key);
	expect(altBytes("b", false)).toBe("\x1bb");
});

test("the shell gets the size that the screen has", async () => {
	const A = { cols: 80, rows: 16 };
	const B = { cols: 80, rows: 17 };
	const sent: unknown[] = [];
	const settle = () => Bun.sleep(20);
	const sender = resizeSender((size) => sent.push(size), 5);

	// Before the terminal opens there is nobody to tell.
	sender.sync(B);
	await settle();
	expect(sent).toEqual([]);
	// The screen changed to B while the terminal opened with A.
	sender.opened(A, B);
	await settle();
	expect(sent).toEqual([B]);

	// Back to the sent size before the timer ends: nothing to send.
	sender.sync(A);
	sender.sync(B);
	await settle();
	expect(sent).toEqual([B]);

	sender.sync(A);
	sender.stop();
	await settle();
	expect(sent).toEqual([B]);

	// The screen object changes in place after its size was sent.
	const screen = { ...B };
	sender.opened(A, screen);
	await settle();
	screen.rows = 30;
	sender.sync({ cols: 80, rows: 30 });
	await settle();
	expect(sent.at(-1)).toEqual({ cols: 80, rows: 30 });
	expect(sent).toHaveLength(3);
});
