import {
	agentId,
	expect,
	ready,
	scrollConversationUp,
	test,
} from "./fixtures.ts";
import { mockRealtime } from "./helpers.ts";

const KINDS = ["sequence", "flowchart-v2", "pie", "mindmap"];
test.afterAll(({ request }) => mockRealtime(request, { action: "restore" }));

test("every showcase diagram renders as it scrolls into view, with no console error (phone)", async ({
	page,
	request,
}) => {
	await ready(page);
	await mockRealtime(request, {
		action: "add-agent",
		machine: "studio",
		name: "diagram-showcase",
		harness: "claude",
	});
	const id = await agentId(request, "name=diagram-showcase");
	await page.evaluate(
		(a) => (location.hash = `#/a/${encodeURIComponent(a)}`),
		id,
	);
	const blocks = page.locator('[data-streamdown="mermaid-block"]');
	await expect(blocks).toHaveCount(KINDS.length);
	const scroller = page
		.getByRole("log", { name: "Conversation with diagram-showcase" })
		.locator(":scope > div")
		.first();
	await expect
		.poll(() =>
			scroller.evaluate(
				(el) => el.scrollHeight - el.clientHeight - el.scrollTop,
			),
		)
		.toBeLessThan(2);
	await scrollConversationUp(scroller, 240);
	await expect(
		page.getByRole("button", { name: "Jump to latest" }),
	).toBeVisible();
	for (let i = KINDS.length - 1; i >= 0; i--) {
		const [block, svg] = [
			blocks.nth(i),
			blocks.nth(i).locator(`svg[aria-roledescription="${KINDS[i]}"]`),
		];
		await expect(async () => {
			await block.scrollIntoViewIfNeeded();
			await expect(block).toBeInViewport({ timeout: 1000 });
			await expect(svg).toBeInViewport({ timeout: 1000 });
		}).toPass({ timeout: 15_000 });
		const fit = () =>
			svg.evaluate((el) => {
				const frame = el.closest('[data-streamdown="mermaid"]')!;
				const pad = Number.parseFloat(getComputedStyle(frame).paddingLeft) || 0;
				const themed = document.adoptedStyleSheets.some((sheet) =>
					Array.from(sheet.cssRules).some(
						(r) =>
							r instanceof CSSStyleRule &&
							r.selectorText.startsWith(`#${el.id} `),
					),
				);
				return {
					natural: Number(el.getAttribute("width")),
					shown: el.getBoundingClientRect().width,
					column: frame.getBoundingClientRect().width - 2 * pad,
					themed,
				};
			});
		const f = await fit();
		expect(f.themed, KINDS[i]).toBe(true);
		expect(f.natural, KINDS[i]).toBeGreaterThan(f.column);
		await expect
			.poll(
				async () => {
					const { shown, column } = await fit();
					return Math.abs(shown - column) < 2;
				},
				{ message: KINDS[i] },
			)
			.toBe(true);
	}
});
