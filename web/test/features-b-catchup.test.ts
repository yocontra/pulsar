import { describe, expect, test } from "bun:test";
import { runInChunks } from "../src/features/catch-up/bulk.ts";
import { paneTitle } from "../src/features/splits/pane-title.ts";

describe("catch-up bulk mark read", () => {
	test("sends at most one chunk at a time and returns the failed items", async () => {
		let live = 0;
		let peak = 0;
		const progress: number[] = [];
		const items = Array.from({ length: 45 }, (_, i) => i);
		const { failed } = await runInChunks(
			items,
			async (n) => {
				peak = Math.max(peak, ++live);
				await Promise.resolve();
				live--;
				if (n % 20 === 3) throw new Error("no");
			},
			(done) => progress.push(done),
			20,
		);
		expect(peak).toBe(20);
		expect(progress).toEqual([20, 40, 45]);
		expect(failed).toEqual([3, 23, 43]);
	});
});

describe("split pane titles", () => {
	test("use page names, never route names or ids", () => {
		expect(
			paneTitle({ route: { view: "page", name: "catch-up", params: {} } }),
		).toBe("Inbox");
		expect(
			paneTitle({ route: { view: "page", name: "flightdeck", params: {} } }),
		).toBe("Tasks");
		expect(paneTitle({ route: { view: "needs" } })).toBe("Inbox");
		const id = "studio:claude:0123456789abcdef";
		expect(paneTitle({ route: { view: "agent", id } })).not.toContain(id);
		expect(paneTitle({ route: { view: "changes", id } })).toBe("Changes");
		expect(paneTitle({ title: "Mine", route: { view: "home" } })).toBe("Mine");
	});
});
