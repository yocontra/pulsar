import type { APIRequestContext, Page } from "@playwright/test";
import { expect, ready, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";

const REPLY = [
	"The fixed path:",
	"",
	"```mermaid",
	"flowchart LR",
	"  A[request A] --> L{lock free?}",
	"  B[request B] --> L",
	"  L -- yes --> R[refresh once]",
	"  L -- no --> W[await the same refresh]",
	"  R --> T((token))",
	"  W --> T",
	"```",
	"",
	"```mermaid",
	"pie title refresh time",
	'  "network" : 70',
	'  "lock wait" : 30',
	"```",
].join("\n");

const KINDS = ["flowchart-v2", "pie"];

test.afterAll(async ({ request }) => {
	await restoreMock(request);
});

async function diagramReply(page: Page, request: APIRequestContext) {
	const { id } = await mockRealtime(request, {
		action: "add-agent",
		name: "diagram-reply",
		harness: "claude",
		machine: "edge-19",
	});
	await mockRealtime(request, { action: "transcript", id: id!, text: REPLY });
	await ready(page);
	await page.evaluate((id) => {
		location.hash = `#/a/${encodeURIComponent(id)}`;
	}, id);
	const turn = page.locator(".ds-turn--assistant", {
		hasText: "The fixed path:",
	});
	const blocks = turn.locator('[data-streamdown="mermaid-block"]');
	for (const [i, kind] of KINDS.entries()) {
		const block = blocks.nth(i);
		await block.scrollIntoViewIfNeeded();
		await expect(
			block.locator(`svg[aria-roledescription="${kind}"]`),
		).toBeVisible({ timeout: 15_000 });
	}
	return turn;
}

test("a flowchart and a pie render at the column's width with no stray refused style (phone)", async ({
	page,
	request,
}) => {
	const turn = await diagramReply(page, request);
	for (const kind of KINDS) {
		const fit = await turn
			.locator(`svg[aria-roledescription="${kind}"]`)
			.evaluate((el) => {
				const frame = el.closest('[data-streamdown="mermaid"]')!;
				const pad = Number.parseFloat(getComputedStyle(frame).paddingLeft) || 0;
				return {
					natural: Number(el.getAttribute("width")),
					shown: el.getBoundingClientRect().width,
					column: frame.getBoundingClientRect().width - 2 * pad,
					themed: document.adoptedStyleSheets.some((sheet) =>
						Array.from(sheet.cssRules).some(
							(r) =>
								r instanceof CSSStyleRule &&
								r.selectorText.startsWith(`#${el.id} `),
						),
					),
				};
			});
		expect(fit.themed, kind).toBe(true);
		expect(fit.natural, kind).toBeGreaterThan(fit.column);
		expect(Math.abs(fit.shown - fit.column), kind).toBeLessThan(2);
	}
});

test("an inline style from app code still fails, next to Mermaid's (phone)", async ({
	page,
	request,
}) => {
	await diagramReply(page, request);
	await page.evaluate(() => {
		const el = document.createElement("div");
		el.innerHTML = '<span style="color: red">x</span>';
		document.body.append(el);
	});
	await expect(
		page.locator("body > div > span", { hasText: "x" }),
	).toBeAttached();
	test.fail();
});
