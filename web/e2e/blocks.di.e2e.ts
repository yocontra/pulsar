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
	for (;;) {
		await openWorkGroups(conv);
		if (!(await closed.count())) break;
		await closed.last().click({ position: { x: 8, y: 8 } });
	}
	await expect(conv.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
}

test("blocks gallery, sans/mono fonts, copy code, lightbox/PDF viewer, and omp tools render cleanly", async ({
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
	).toContainText("issue-desk.label_issue");
	const bash = conv
		.locator('.ev.tool[data-tool="Bash"]:has(.ds-tool-cmd)')
		.first();
	const fonts = await bash.evaluate((el) => ({
		verb: getComputedStyle(el.querySelector(".ds-tool-verb")!).fontFamily,
		cmd: getComputedStyle(el.querySelector(".ds-tool-cmd")!).fontFamily,
	}));
	expect(fonts.verb).not.toMatch(/mono/i);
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

	await conv.locator(".ds-thumb").first().click();
	await expect(page.locator(".ds-lightbox .ds-lightbox-count")).toHaveText(
		/^1 of [4-9]$/,
	);
	await page.keyboard.press("Escape");
	await conv.locator(".ds-doc").first().click();
	await expect(page.locator('.ds-pdf iframe[src^="blob:"]')).toBeVisible();
	await page.keyboard.press("Escape");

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
	).toContainText("lines 12–14");
	await expect(ompConv.locator('[data-tool="web_fetch"]').first()).toHaveClass(
		/is-error/,
	);
});
