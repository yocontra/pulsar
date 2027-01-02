import { expect, test } from "bun:test";
import { buildItems } from "../src/data/items.ts";
import { toMessages } from "../src/session/messages.ts";
import { holdPlace, markPlace } from "../src/session/place.ts";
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

test("a start past a shrunken transcript is lost, a normal one is not", () => {
	const maxArrayLength = 0xffffffff;
	const lastWindow = latestStart(maxArrayLength);
	expect(lastWindow % 50).toBe(0);
	expect(lastWindow + SPAN).toBeGreaterThan(maxArrayLength);
	expect(startLost(lastWindow, maxArrayLength)).toBe(false);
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

test("earlier messages do not move the reader, also after a scroll", () => {
	const sc = { scrollTop: 50 } as HTMLElement;
	const row = (at: number) => {
		const el = {
			at,
			isConnected: true,
			getBoundingClientRect: () => ({ top: el.at - sc.scrollTop }),
		};
		return el;
	};
	const rows = [row(100), row(300)];
	const place = {
		sc,
		marks: rows.map((r) => markPlace(r as unknown as Element, sc)),
	};
	const add = (px: number) => {
		for (const r of rows) r.at += px;
	};

	sc.scrollTop = 80;
	holdPlace(place);
	expect(sc.scrollTop).toBe(80);
	add(500);
	holdPlace(place);
	expect(sc.scrollTop).toBe(580);
	sc.scrollTop = 200;
	holdPlace(place);
	holdPlace(place);
	expect(sc.scrollTop).toBe(200);
	// The first row can be built again. The next one then holds the place.
	rows[0]!.isConnected = false;
	add(40);
	holdPlace(place);
	expect(sc.scrollTop).toBe(240);
});
