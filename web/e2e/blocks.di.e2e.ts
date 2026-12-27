import type { Page } from "@playwright/test";
import { expectCleanCopy } from "./copy.ts";
import { expect, test } from "./fixtures.ts";
import { isPhone, openAgent } from "./helpers.ts";
import { openContainingWorkGroups, openWorkGroups } from "./work-groups.ts";

async function openAll(page: Page) {
	const conv = page.locator(".ds-conv").first();
	const closed = conv.locator(
		'.ds-tool[data-state="closed"] > .ds-tool-head:visible, .ds-reason[data-state="closed"] > .ds-reason-head:visible',
	);
	await openWorkGroups(conv);
	// One real click checks the target. The gallery has about 100 blocks, so
	// the rest get their click events at once.
	if (await closed.count())
		await closed.last().click({ position: { x: 8, y: 8 } });
	await expect
		.poll(
			async () => {
				await openWorkGroups(conv);
				const n = await closed.count();
				await closed.evaluateAll((heads) => {
					for (const head of heads) (head as HTMLElement).click();
				});
				return n;
			},
			{ timeout: 15_000 },
		)
		.toBe(0);
	await expect(conv.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
}

test("blocks gallery, sans/mono fonts, and copy code render cleanly", async ({
	page,
	request,
}) => {
	test.setTimeout(90_000);
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async (v: string) => {
					document.body.dataset.copied = v;
				},
			},
		});
	});
	await page.emulateMedia({ colorScheme: "dark" });
	await openAgent(page, request, "fixture=blocks");
	const conv = page.locator(".ds-conv").first();
	const spawn = page
		.locator('[data-tool="spawn_agent"]')
		.filter({ hasText: "runtime_debt" })
		.first();
	await openContainingWorkGroups(spawn);
	await spawn.locator(".ds-tool-head").click();
	await expect(spawn).toContainText(
		"The transcript stores this message encrypted.",
	);
	const block = page
		.locator(".ds-prose .ds-code")
		.filter({ hasText: "const clock = 42;" })
		.first();
	await block.getByRole("button", { name: "Copy code" }).click();
	await expect(page.locator("body")).toHaveAttribute(
		"data-copied",
		`const clock = 42;\n//${"x".repeat(100)}`,
	);

	await openAll(page);
	for (const tool of [
		"Read",
		"Edit",
		"Bash",
		"TodoWrite",
		"AskUserQuestion",
		"ExitPlanMode",
		"FrobnicateWidget",
		"apply_patch",
		"exec",
	])
		await expect
			.poll(() => conv.locator(`[data-tool="${tool}"]`).count())
			.toBeGreaterThanOrEqual(1);
	await expect(
		conv.locator('[data-tool="mcp__issue-desk__label_issue"] .ds-tool-head'),
	).toContainText("Label issue");
	const ctx = conv.locator(
		'[data-tool="mcp__plugin_context-mode_context-mode__ctx_execute"]',
	);
	await expect(ctx).toHaveCSS("border-top-left-radius", "12px");
	await expect(ctx.locator(".ds-code").first()).toHaveCSS(
		"border-top-left-radius",
		"8px",
	);
	await expect(ctx.locator(".ds-tool-verb")).toHaveText("Python script");
	await expect(ctx.locator(".mcp-provider")).toHaveText("Context Mode");
	await expect(ctx.locator('[data-lang="python"] pre')).toContainText(
		"from pathlib",
	);
	await expect(ctx).not.toContainText("Arguments");
	await expect(
		ctx.locator('[data-lang="python"] pre span[style*="color"]').first(),
	).toBeAttached();
	expect(
		await conv
			.locator(".k-mcp")
			.evaluateAll((nodes) =>
				nodes.every((el) => el.scrollWidth <= el.clientWidth + 1),
			),
	).toBe(true);
	const bash = conv
		.locator('.ev.tool[data-tool="Bash"]:has(.ds-tool-cmd)')
		.first();
	const fonts = await bash.evaluate((el) => ({
		verb: getComputedStyle(el.querySelector(".ds-tool-verb")!).fontFamily,
		cmd: getComputedStyle(el.querySelector(".ds-tool-cmd")!).fontFamily,
	}));
	// The phone's tool rows are monospace from end to end (web/DESIGN.md).
	if (isPhone()) expect(fonts.verb).toMatch(/mono/i);
	else expect(fonts.verb).not.toMatch(/mono/i);
	expect(fonts.cmd).toMatch(/mono/i);

	const text = await conv.evaluate((el) => {
		const cut = [...el.querySelectorAll<HTMLElement>(".is-cut-json")];
		for (const c of cut) c.hidden = true;
		// biome-ignore lint/performance/useDomNodeTextContent: rendered text check
		const t = (el as HTMLElement).innerText;
		for (const c of cut) c.hidden = false;
		return t;
	});
	expect(text).not.toMatch(/\[object Object\]|\bundefined\b/);
	expect(text.includes("\u001b")).toBe(false);
	await expectCleanCopy(
		page,
		`${isPhone() ? "phone" : "desktop"} blocks`,
		".ds-conv :is(.ds-author, .ds-tool-verb, .ds-tool-meta, .ds-reason-head, .ds-divider, .ds-system, .ds-notice)",
	);
});

test("lightbox and PDF viewer open from the blocks gallery", async ({
	page,
	request,
}) => {
	await openAgent(page, request, "fixture=blocks");
	const conv = page.locator(".ds-conv").first();
	await conv.locator(".ds-thumb").first().click();
	await expect(page.locator(".ds-lightbox .ds-lightbox-count")).toHaveText(
		/^1 of [4-9]$/,
	);
	const counter = page.locator(".ds-lightbox-count");
	const box = (await counter.boundingBox())!;
	expect(
		Math.abs(box.x + box.width / 2 - page.viewportSize()!.width / 2),
	).toBeLessThan(1);
	expect(box.height).toBeLessThan(24);
	await page.keyboard.press("Escape");
	await conv.locator(".ds-doc").first().click();
	await expect(page.locator('.ds-pdf iframe[src^="blob:"]')).toBeVisible();
});

test("omp tools render cleanly", async ({ page, request }) => {
	test.setTimeout(90_000);
	await openAgent(page, request, "fixture=omp-blocks");
	const ompConv = page.locator(".ds-conv").first();
	await expect(ompConv.locator('[data-tool="wait"]')).toBeAttached({
		timeout: 15_000,
	});
	await openAll(page);
	await expect(
		ompConv
			.locator('[data-tool="read"]')
			.filter({ hasText: "parse.ts" })
			.first()
			.locator(".ds-tool-head"),
	).toContainText("Lines 12–14");
	await expect(ompConv.locator('[data-tool="web_fetch"]').first()).toHaveClass(
		/is-error/,
	);
});
