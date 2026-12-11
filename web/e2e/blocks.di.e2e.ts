import type { Page } from "@playwright/test";
import { SAMPLE_PDF } from "../mock/images.ts";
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

test("collapsed scripts, provider plan, outgoing PDF, reasoning image, and copy code", async ({
	page,
	request,
}) => {
	const code = 'const output = await Promise.resolve("hello");';
	const upload = "Q".repeat(24);
	const pdfId = `outgoing:m_qa:${upload}`;
	await page.route("**/transcript", (route) =>
		route.fulfill({
			json: {
				available: true,
				cursor: null,
				events: [
					{
						id: "script-preview",
						ts: 1,
						role: "assistant",
						kind: "tool_call",
						text: "",
						tool: {
							name: "exec",
							callId: "script-preview",
							input: code,
							done: true,
						},
					},
					{
						id: "plan-cleared",
						ts: 2,
						role: "assistant",
						kind: "text",
						text: "",
						checklist: [],
					},
					{
						id: "plan-current",
						ts: 3,
						role: "assistant",
						kind: "text",
						text: "Provider plan",
						checklist: [
							{ text: "Compare invoices", status: "active", priority: "high" },
							{ text: "Read the ledger", status: "done", priority: "low" },
						],
					},
					{
						id: "attachment",
						ts: 4,
						role: "user",
						kind: "text",
						text: `Read these\n\nAttached: /fixture/up_${upload}-manual.pdf (application/pdf, 868 B)\nAttached: /fixture/up_${"R".repeat(24)}-report.csv (text/csv, 4 B)`,
						documents: [
							{
								id: pdfId,
								url: `/api/v1/agents/fixture/transcript/images/${encodeURIComponent(pdfId)}`,
								name: "manual.pdf",
								mediaType: "application/pdf",
								bytes: SAMPLE_PDF.length,
							},
						],
					},
					{
						id: "thought",
						role: "assistant",
						kind: "thinking",
						ts: 5,
						text: "[image]",
						images: [
							{
								id: "thought-image",
								mediaType: "image/png",
								url: "/api/v1/agents/fixture/transcript/images/thought-image",
							},
						],
					},
				],
			},
		}),
	);
	await page.route("**/images/*", (route) =>
		route.fulfill(
			route.request().url().includes("thought-image")
				? {
						contentType: "image/png",
						body: Buffer.from(
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=",
							"base64",
						),
					}
				: { contentType: "application/pdf", body: Buffer.from(SAMPLE_PDF) },
		),
	);
	await openAgent(page, request, "fixture=blocks");
	await expect(
		page.locator(
			'.ds-tool[data-tool="exec"] .ds-tool-head code[data-lang="javascript"]',
		),
	).toHaveText(code);
	await expect(
		page.locator('[data-ev-id="plan-current"] .ds-todos li.t-active'),
	).toHaveText("Compare invoices");
	await expect(page.locator('[data-ev-id="plan-cleared"]')).toHaveCount(0);
	await expect(page.getByText("manual.pdf", { exact: true })).toHaveCount(1);
	await expect(page.getByText("report.csv", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Open manual.pdf" }).click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.keyboard.press("Escape");
	const header = page.getByRole("button", { name: "Thought", exact: true });
	await header.click();
	await page
		.locator(".ds-reason")
		.filter({ has: header })
		.getByRole("button", { name: "Open image" })
		.click();
	await expect(page.locator(".ds-lightbox img")).toBeVisible();
	await page.keyboard.press("Escape");
});

test("gallery renders blocks cleanly (dark), copies code, opens lightbox/PDF, and renders omp tools", async ({
	page,
	request,
}) => {
	const platform = isPhone() ? "phone" : "desktop";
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
	await expect(conv.locator('[data-tool="FrobnicateWidget"]')).toBeAttached();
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
	await expect(conv.getByText(/Wrote\s+xd:\/\/mcp__/)).toHaveCount(0);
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
		`${platform} blocks`,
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
