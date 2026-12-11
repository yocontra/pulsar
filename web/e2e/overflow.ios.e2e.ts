import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";
import { expandWorkGroupsForLayout } from "./work-groups.ts";

test.use({ viewport: { width: 320, height: 812 } });
test.afterAll(async ({ request }) => {
	await restoreMock(request);
});

const wide = (tag: string) =>
	`https://example.com/a/really/long/url/without/breakpoints?q=${tag}_Supercalifragilisticexpialidocious\n\n/Users/someone/Projects/pulsar/web/src/features/git/components/AnotherVeryLongFileNameWithoutBreaks.tsx\n\n| c1 | c2 | c3 | c4 |\n| --- | --- | --- | --- |\n| long-cell-value-without-spaces | 1234567890 | https://example.com/long/url | x |\n\n\`\`\`sh\nbun x very-long-command --flag=value --another-flag=another-value\n\`\`\``;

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
			if (!clipped)
				found.add(
					`${el.tagName.toLowerCase()} ${Math.round(r.right)} > ${Math.round(edge)}`,
				);
		}
		return [...found].slice(0, 20);
	});
}

test("chat-blocks gallery, diagrams, math, and long tokens stay in column at 320px", async ({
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

	const { id } = await mockRealtime(request, {
		action: "add-agent",
		name: "overflow-diagrams-320",
		harness: "claude",
		machine: "edge-18",
	});
	await mockRealtime(request, {
		action: "transcript",
		id,
		text: "```mermaid\nflowchart LR\n  A[step one] --> B[step two]\n```\n\n$$\\sum_{k=0}^{r} 2^k$$",
	});
	const tag = `wide320x${Date.now().toString(36)}`;
	for (const extra of [
		{},
		{ role: "user" },
		{ role: "peer", from: "codex@long-machine-name · m_0123456789" },
	])
		await mockRealtime(request, {
			action: "transcript",
			id,
			text: wide(tag),
			...extra,
		});
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const c2 = page.locator(".ds-conv").first();
	await expect(
		c2.locator('svg[aria-roledescription="flowchart-v2"]'),
	).toBeVisible({ timeout: 15_000 });
	await expect(c2.locator(".katex").first()).toBeVisible();
	expect(
		await page
			.getByPlaceholder("Message")
			.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
	).toBeGreaterThanOrEqual(16);
	const table = c2
		.locator('[data-streamdown="table-wrapper"] > div:has(table)')
		.first();
	await table.evaluate((el) => el.scrollTo({ left: 180 }));
	await expect
		.poll(() => table.evaluate((el) => el.scrollLeft))
		.toBeGreaterThan(0);
	expect(await sidewaysOverflow(page)).toEqual([]);
});
