import type { Page } from "@playwright/test";
import type { TranscriptEvent } from "../src/api/types.ts";
import { expect, scrollConversationUp, test } from "./fixtures.ts";
import { mockRealtime, openAgent, restoreMock } from "./helpers.ts";

const scroller = (p: Page) => p.locator(".ds-scroller > div").first();
const fromEnd = (p: Page) =>
	scroller(p).evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight);

/** Serves one transcript page to each read. The live stream stays real. */
async function servePage(page: Page, events: () => TranscriptEvent[]) {
	await page.route(/\/api\/v1\/agents\/[^/]+\/transcript(\?|$)/, (route) =>
		route.fulfill({
			json: { events: events(), cursor: null, available: true },
		}),
	);
}

const texts = (tag: string, n: number, from: number): TranscriptEvent[] =>
	Array.from({ length: n }, (_, i) => ({
		id: `${tag}-${i}`,
		ts: from + i * 1000,
		role: i % 2 ? "assistant" : "user",
		kind: "text",
		text: `${tag} line ${i}`,
	}));

test.afterEach(({ request }) => restoreMock(request));

test("an open tool card stays open when an event arrives in a long turn", async ({
	page,
	request,
}) => {
	const from = Date.now() - 3_600_000;
	const turn = Array.from({ length: 160 }, (_, i): TranscriptEvent[] => {
		const tool = { name: "Bash", callId: `call-${i}` };
		return [
			{
				id: `call-${i}`,
				ts: from + i * 2000,
				role: "assistant",
				kind: "tool_call",
				text: "",
				tool: { ...tool, input: { command: `echo step-${i}` } },
			},
			{
				id: `result-${i}`,
				ts: from + i * 2000 + 1000,
				role: "tool",
				kind: "tool_result",
				text: `step-${i} finished`,
				tool,
			},
		] as TranscriptEvent[];
	}).flat();
	await servePage(page, () => turn);
	const id = await openAgent(page, request, "status=idle machine=edge-19", {
		ready: true,
	});
	const card = page.locator(".ds-tool", { hasText: "step-159" }).last();
	// The group can render again while the page still loads, and then it is
	// closed. Each step is short and the block repeats until the card is open
	// at the end of the list in one pass.
	const group = page.locator(".ds-work-group", { has: card }).last();
	await expect(async () => {
		if (!(await card.isVisible()))
			await group.locator("> summary").click({ timeout: 1000 });
		await expect(card).toBeVisible({ timeout: 1000 });
		if ((await card.getAttribute("data-state", { timeout: 1000 })) !== "open")
			await card.locator(".ds-tool-head").click({ timeout: 1000 });
		await expect(card).toHaveAttribute("data-state", "open", { timeout: 1000 });
		expect(await fromEnd(page)).toBeLessThan(2);
	}).toPass();
	await card.evaluate((el) => el.setAttribute("data-e2e-same", ""));

	const text = `after ${Date.now().toString(36)}`;
	await mockRealtime(request, { action: "transcript", id, text });
	await expect(page.locator(".transcript")).toContainText(text);
	const same = page.locator("[data-e2e-same]");
	await expect(same).toHaveCount(1);
	await expect(same).toHaveAttribute("data-state", "open");
});

test("a transcript that shrinks after a scroll-up still shows its messages", async ({
	page,
	request,
}) => {
	const from = Date.now() - 3_600_000;
	let events = texts("old", 400, from);
	await servePage(page, () => events);
	await openAgent(page, request, "status=idle machine=edge-19", {
		ready: true,
	});
	const conversation = page.locator(".transcript");
	await expect(conversation).toContainText("old line 399");
	await expect.poll(() => fromEnd(page)).toBeLessThan(2);
	await scrollConversationUp(scroller(page), 1200);
	await expect.poll(() => fromEnd(page)).toBeGreaterThan(400);

	await page.evaluate(() => {
		const w = window as { __emptyFrames?: number };
		w.__emptyFrames = 0;
		const watch = () => {
			if (!document.querySelector(".transcript .ds-conv > *"))
				w.__emptyFrames!++;
			requestAnimationFrame(watch);
		};
		watch();
	});
	events = texts("new", 60, Date.now() + 60_000);
	await page.evaluate(() =>
		dispatchEvent(new Event("pulsar:transcript-stale")),
	);
	await expect(conversation).toContainText("new line 59");
	await expect(conversation).toContainText("new line 0");
	expect(
		await page.evaluate(
			() => (window as { __emptyFrames?: number }).__emptyFrames,
		),
	).toBe(0);
});
