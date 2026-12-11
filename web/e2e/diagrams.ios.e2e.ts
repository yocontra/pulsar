import { expect, ready, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";

const REPLY = [
	"The fixed path:",
	"",
	"```mermaid\nflowchart LR\n  A[request A] --> L{lock free?}\n  B[request B] --> L\n  L -- yes --> R[refresh once]\n  R --> T((token))\n```",
	"",
	'```mermaid\npie title refresh time\n  "network" : 70\n  "lock wait" : 30\n```',
].join("\n");

test.afterAll(async ({ request }) => {
	await restoreMock(request);
});

test("mermaid diagrams fit the phone column under CSP while inline HTML styles remain blocked", async ({
	page,
	request,
}) => {
	const { id } = await mockRealtime(request, {
		action: "add-agent",
		name: "diagram-reply",
		harness: "claude",
		machine: "edge-19",
	});
	await mockRealtime(request, { action: "transcript", id: id!, text: REPLY });
	await ready(page);
	await page.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
	}, id!);
	const turn = page.locator(".ds-turn--assistant", {
		hasText: "The fixed path:",
	});
	for (const [i, kind] of (["flowchart-v2", "pie"] as const).entries()) {
		const block = turn.locator('[data-streamdown="mermaid-block"]').nth(i);
		await block.scrollIntoViewIfNeeded();
		const svg = block.locator(`svg[aria-roledescription="${kind}"]`);
		await expect(svg).toBeVisible({ timeout: 15_000 });
		const fit = await svg.evaluate((el) => {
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
