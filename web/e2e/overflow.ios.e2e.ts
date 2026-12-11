import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";
import { expandWorkGroupsForLayout } from "./work-groups.ts";

test.use({ viewport: { width: 320, height: 812 } });
test.afterAll(async ({ request }) => {
	await restoreMock(request);
});

const wide = (tag: string) =>
	[
		"https://example.com/a/really/long/url/that/keeps/going/without/any/break/points/at/all?with=query&params=thatarealsolong#and-a-fragment",
		"",
		`/Users/someone/Projects/pulsar/web/src/features/git/components/really-long-component-name/AnotherVeryLongFileNameWithoutBreaks.tsx and ${tag}_Supercalifragilisticexpialidocious`,
		"",
		"Inline: `const reallyLongIdentifierName = someObject.withAVeryLongPropertyChain.andAnotherOne.andYetAnotherVeryLongOne()`",
		"",
		"| column one | column two | column three | column four | column five | column six |",
		"| --- | --- | --- | --- | --- | --- |",
		"| some-long-cell-value-without-spaces | another-long-cell-value | 1234567890 | x | y | https://example.com/long/url/in/a/table/cell |",
		"",
		"```sh",
		"bun x some-very-long-command --with-a-flag=value --and-another-flag=another-value --and-one-more-flag-that-keeps-going=true",
		"```",
	].join("\n");

async function sidewaysOverflow(page: Page) {
	return page.evaluate(() => {
		const found = new Set<string>();
		const sc = document.querySelector<HTMLElement>(
			".ds-scroller > div:first-child",
		);
		if (!sc) return ["no scroller"];
		const doc = document.scrollingElement;
		if (doc && doc.scrollWidth > doc.clientWidth)
			found.add(`page ${doc.scrollWidth} > ${doc.clientWidth}`);
		if (sc.scrollWidth > sc.clientWidth)
			found.add(`scroller ${sc.scrollWidth} > ${sc.clientWidth}`);
		const col = sc.querySelector<HTMLElement>(".ds-column");
		if (!col) return ["no conversation column"];
		const edge =
			col.getBoundingClientRect().right -
			Number.parseFloat(getComputedStyle(col).paddingRight);
		for (const el of col.querySelectorAll("*")) {
			const r = el.getBoundingClientRect();
			if (!r.width || r.right <= edge + 0.5) continue;
			let clipped = false;
			for (let p = el.parentElement; p && p !== col; p = p.parentElement)
				if (
					getComputedStyle(p).overflowX !== "visible" &&
					p.getBoundingClientRect().right <= edge + 0.5
				) {
					clipped = true;
					break;
				}
			if (clipped) continue;
			found.add(
				`${el.tagName.toLowerCase()} ends at ${Math.round(r.right)} > ${Math.round(edge)}`,
			);
		}
		return [...found].slice(0, 20);
	});
}

test("the chat-blocks gallery, every card open, stays in its column at 320px", async ({
	page,
	request,
}) => {
	test.setTimeout(90_000);
	await page.goto(
		`/#/a/${encodeURIComponent(await agentId(request, "fixture=blocks"))}`,
	);
	const conv = page.locator(".ds-conv").first();
	await expect(conv.locator('[data-tool="FrobnicateWidget"]')).toBeAttached();
	for (let pass = 0; pass < 3; pass++) {
		await expandWorkGroupsForLayout(conv);
		const closed = conv.locator(
			'.ds-tool[data-state="closed"] > .ds-tool-head, .ds-reason[data-state="closed"] > .ds-reason-head',
		);
		await closed.filter({ visible: true }).evaluateAll((heads) => {
			for (const h of heads) (h as HTMLElement).click();
		});
		await expect(conv.getByText("Loading…")).toHaveCount(0, {
			timeout: 30_000,
		});
		if ((await closed.count()) === 0) break;
	}
	expect(await sidewaysOverflow(page)).toEqual([]);
});

test("diagrams, math, and long unbreakable tokens stay in their column at 320px", async ({
	page,
	request,
}) => {
	const { id } = await mockRealtime(request, {
		action: "add-agent",
		name: "overflow-diagrams-320",
		harness: "claude",
		machine: "edge-18",
	});
	await mockRealtime(request, {
		action: "transcript",
		id,
		text: [
			"Diagrams wide320:",
			"",
			"```mermaid\nflowchart LR\n  A[step one] --> B[step two] --> C[step three] --> D[step four]\n```",
			"",
			"$$\\sum_{k=0}^{r} 2^k \\cdot 50\\,\\text{ms} + \\sum_{k=0}^{r} 3^k \\cdot 70\\,\\text{ms}$$",
		].join("\n"),
	});
	const tag = `wide320x${Date.now().toString(36)}`;
	for (const extra of [
		{},
		{ role: "user" },
		{
			role: "peer",
			from: "codex@a-really-long-machine-name-without-breaks · m_0123456789abcdef",
		},
	])
		await mockRealtime(request, {
			action: "transcript",
			id,
			text: wide(tag),
			...extra,
		});
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const conv = page.locator(".ds-conv").first();
	await expect(
		conv.locator('svg[aria-roledescription="flowchart-v2"]'),
	).toBeVisible({ timeout: 15_000 });
	await expect(conv.locator(".katex").first()).toBeVisible();
	await expect(
		conv.getByText(`${tag}_Supercalifragilisticexpialidocious`),
	).toHaveCount(3);
	const composer = page.getByPlaceholder("Message");
	await composer.tap();
	expect(
		await composer.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
	).toBeGreaterThanOrEqual(16);
	const table = conv
		.locator('[data-streamdown="table-wrapper"] > div:has(table)')
		.filter({ hasText: "some-long-cell-value-without-spaces" })
		.first();
	await table.evaluate((el) => el.scrollTo({ left: 180 }));
	await expect
		.poll(() => table.evaluate((el) => el.scrollLeft))
		.toBeGreaterThan(0);
	await expect(page.locator(".ds-scroller > div:first-child")).toHaveJSProperty(
		"scrollLeft",
		0,
	);
	expect(await sidewaysOverflow(page)).toEqual([]);
});
