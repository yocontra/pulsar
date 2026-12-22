import { expect, test } from "bun:test";
import { buildItems } from "../src/session/items.ts";
import { toMessages } from "../src/session/messages.ts";
import { latestStart, SPAN, startLost } from "../src/session/window.ts";
import { makeTranscriptEvent as ev } from "./helpers.tsx";

test("replay: the first message keeps its key while a long turn grows", () => {
	const events = Array.from({ length: 900 }, (_, i) => ev(`e${i}`, i));
	const keys: string[] = [];
	for (let n = 300; n <= events.length; n++) {
		const start = latestStart(n);
		const shown = events.slice(0, n).slice(start, start + SPAN);
		expect(shown.at(-1)!.id).toBe(`e${n - 1}`);
		expect(shown.length).toBeGreaterThanOrEqual(300);
		keys.push(toMessages(buildItems(shown))[0]!.id);
	}
	const remounts = keys.filter((k, i) => i > 0 && k !== keys[i - 1]).length;
	expect(remounts).toBe(12);
});

test("a scroll-up at any length keeps the newest events in the span", () => {
	for (let n = 0; n < 1000; n++)
		expect(latestStart(n) + SPAN).toBeGreaterThanOrEqual(n);
});

test("a start past a shrunken transcript is lost, a normal one is not", () => {
	expect(startLost(100, 60)).toBe(true);
	expect(startLost(50, 60)).toBe(true);
	expect(startLost(60, 60)).toBe(true);
	for (let n = 0; n < 1000; n++) {
		const start = latestStart(n);
		expect(startLost(start, n)).toBe(false);
		// Removal of one local message must not move a reader.
		expect(startLost(start, n - 1)).toBe(false);
		expect(startLost(Math.max(0, n - SPAN), n)).toBe(false);
	}
});
