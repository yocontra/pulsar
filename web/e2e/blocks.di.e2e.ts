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

test("collapsed scripts, provider plan, outgoing PDF, and reasoning image work", async ({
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
	const card = page.locator('.ds-tool[data-tool="exec"]');
	const preview = card.locator('.ds-tool-head code[data-lang="javascript"]');
	await expect(preview).toHaveText(code);
	await expect(card).toHaveAttribute("data-state", "closed");

	const list = page.locator('[data-ev-id="plan-current"] .ds-todos');
	await expect(list.locator("li.t-active")).toHaveText("Compare invoices");
	await expect(list.locator("li.t-done")).toHaveText("Read the ledger");
	await expect(page.locator('[data-ev-id="plan-cleared"]')).toHaveCount(0);

	await expect(page.getByText("manual.pdf", { exact: true })).toHaveCount(1);
	await expect(page.getByText("report.csv", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Open manual.pdf" }).click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.keyboard.press("Escape");

	const header = page.getByRole("button", { name: "Thought", exact: true });
	const thought = page.locator(".ds-reason").filter({ has: header });
	await header.click();
	await expect(thought).not.toContainText("[image]");
	await thought.getByRole("button", { name: "Open image" }).click();
	await expect(page.locator(".ds-lightbox img")).toBeVisible();
	await page.keyboard.press("Escape");
});

test("thinking, replies copy code cleanly and encrypted/encoded message cards show readable text", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async (value: string) => {
					document.body.dataset.copied = value;
				},
			},
		});
	});
	await openAgent(page, request, "fixture=blocks");
	const thought = page.locator(".ds-reason:not(.is-hidden)").first();
	await thought.locator(".ds-reason-head").click();
	for (const block of [
		thought.locator(".ds-code"),
		page
			.locator(".ds-prose .ds-code")
			.filter({ hasText: "const clock = 42;" })
			.first(),
	]) {
		await expect(block.locator(".ds-code-label")).toHaveText(/typescript/i);
		await block.getByRole("button", { name: "Copy code" }).click();
		await expect(
			block.getByRole("button", { name: "Copied", exact: true }),
		).toBeVisible();
		await expect(page.locator("body")).toHaveAttribute(
			"data-copied",
			`const clock = 42;\n//${"x".repeat(100)}`,
		);
		await page.locator("body").evaluate((body) => delete body.dataset.copied);
	}

	const spawn = page
		.locator('[data-tool="spawn_agent"]')
		.filter({ hasText: "runtime_debt" })
		.first();
	await openContainingWorkGroups(spawn);
	await spawn.locator(".ds-tool-head").click();
	await expect(spawn).toContainText(
		"The transcript stores this message encrypted.",
	);
	await expect(spawn).not.toContainText("gAAAA");
	const encrypted = page
		.locator('[data-tool="send_message"]')
		.filter({ hasText: "inventory" })
		.first();
	await openContainingWorkGroups(encrypted);
	await encrypted.locator(".ds-tool-head").click();
	const verb = (await encrypted.locator(".ds-tool-verb").boundingBox())!;
	const recipient = (await encrypted.locator(".ds-tool-target").boundingBox())!;
	if (phone) expect(recipient.y).toBeGreaterThanOrEqual(verb.y + verb.height);
	else
		expect(
			Math.abs(verb.y + verb.height / 2 - (recipient.y + recipient.height / 2)),
		).toBeLessThan(1.5);
	const encoded = page
		.locator('[data-tool="send_message"]')
		.filter({ hasText: "reviewer" })
		.first();
	await openContainingWorkGroups(encoded);
	await encoded.locator(".ds-tool-head").click();
	await expect(encoded.locator(".ds-sent")).toHaveText("Review is ready.");
});

test("every chat block has its renderer (dark)", async ({ page, request }) => {
	const platform = isPhone() ? "phone" : "desktop";
	test.setTimeout(90_000);
	await page.emulateMedia({ colorScheme: "dark" });
	await openAgent(page, request, "fixture=blocks");
	const conv = page.locator(".ds-conv").first();
	await expect(conv.locator('[data-tool="FrobnicateWidget"]')).toBeAttached();
	await openAll(page);
	const has = async (selector: string, min = 1) =>
		expect
			.poll(() => conv.locator(selector).count(), { message: selector })
			.toBeGreaterThanOrEqual(min);
	for (const tool of [
		"Read",
		"Edit",
		"MultiEdit",
		"Write",
		"NotebookEdit",
		"Bash",
		"BashOutput",
		"KillShell",
		"Grep",
		"Glob",
		"LS",
		"WebFetch",
		"WebSearch",
		"TodoWrite",
		"AskUserQuestion",
		"ExitPlanMode",
		"Skill",
		"Agent",
		"SendMessage",
		"ToolSearch",
		"mcp__tracker__create_issue",
		"mcp__browser__screenshot",
		"FrobnicateWidget",
		"advisor",
		"update_plan",
		"exec_command",
		"apply_patch",
		"view_image",
		"web_search",
		"local_shell",
		"exec",
		"spawn_agent",
		"eval",
		"todo",
		"task",
		"ask",
		"wait",
	])
		await has(`[data-tool="${tool}"]`);
	const xd = conv.locator('[data-tool="mcp__issue-desk__label_issue"]');
	await expect(xd.locator(".ds-tool-head")).toContainText(
		"issue-desk.label_issue",
	);
	await expect(conv.getByText(/Wrote\s+xd:\/\/mcp__/)).toHaveCount(0);
	await has(".ds-slash");
	await has(".ds-user-shell");
	await has(".ds-system-out", 2);
	await has(".ds-divider.is-interrupted", 2);
	await has(".ds-divider.is-compacted", 3);
	await has(".ds-notice, .ds-job-result", 3);
	await has(".ds-reason.is-hidden", 2);
	await has(".ev.peer", 4);
	await has(".ds-notice-turn", 7);
	await has(".ds-results li", 3);
	await has(".ds-todos li", 7);
	await has(".ds-patch-file", 3);
	await has(".ds-plan");
	await has(".ds-tool.is-denied");
	await has(".ds-tool.is-stopped");
	await has(".ds-tool.is-error", 3);
	await has("img.transcript-image", 4);

	const script = conv
		.locator('[data-tool="exec"]')
		.filter({ hasText: "bun test net --reporter=dots" });
	await script.getByRole("button", { name: /Show script/ }).click();
	const shown = script.locator(".ds-cmd-script .ds-code");
	await expect(shown).toHaveClass(/is-formatted/);
	await shown.getByRole("button", { name: "Original" }).click();
	await expect(shown).not.toHaveClass(/is-formatted/);

	const text = await conv.evaluate((el) => {
		const cut = [...el.querySelectorAll<HTMLElement>(".is-cut-json")];
		for (const c of cut) c.hidden = true;
		// biome-ignore lint/performance/useDomNodeTextContent: the rendered text is what a person reads.
		const t = (el as HTMLElement).innerText;
		for (const c of cut) c.hidden = false;
		return t;
	});
	expect(text).not.toMatch(/\[object Object\]|\bundefined\b/);
	expect(text).not.toContain("\u001b");
	expect(text).not.toContain("This came from another Claude session");
	await expectCleanCopy(
		page,
		`${platform} blocks`,
		".ds-conv :is(.ds-author, .ds-tool-verb, .ds-tool-meta, .ds-reason-head, .ds-divider, .ds-system, .ds-notice, .ds-tool-note, .ds-tool-state-note, .ds-plan-verdict, .ds-edit-label, .ds-match-count)",
	);

	await conv.locator(".ds-thumb").first().click();
	const box = page.locator(".ds-lightbox");
	await expect(box.locator(".ds-lightbox-count")).toHaveText(/^1 of [4-9]$/);
	await box.getByRole("button", { name: "Zoom in" }).click();
	await expect(box.locator("img")).toHaveAttribute("style", /scale\(1\.5\)/);
	await page.keyboard.press("Escape");
	const doc = conv.locator(".ds-doc").first();
	await expect(doc).toContainText("refresh-flow.pdf");
	await doc.click();
	await expect(page.locator('.ds-pdf iframe[src^="blob:"]')).toBeVisible();
	await page.keyboard.press("Escape");
});

test("omp's tool cards in an omp agent", async ({ page, request }) => {
	await openAgent(page, request, "fixture=omp-blocks");
	const conv = page.locator(".ds-conv").first();
	await expect(conv.locator('[data-tool="wait"]')).toBeAttached({
		timeout: 15_000,
	});
	const notice = conv.locator("details.ds-job-result").first();
	await expect(notice.locator("summary")).toHaveText(
		"Background job bg_2 completed",
	);
	await notice.locator("summary").click();
	await expect(notice.locator("pre")).toHaveText("bench <test> passed");
	await openAll(page);
	const card = (tool: string, text?: string) => {
		const all = conv.locator(`[data-tool="${tool}"]`);
		return (text ? all.filter({ hasText: text }) : all).first();
	};
	await expect(card("read", "parse.ts").locator(".ds-tool-head")).toContainText(
		"lines 12–14",
	);
	await expect(card("grep").locator(".ds-tool-head")).toContainText(
		"2 matches",
	);
	await expect(card("glob").locator(".ds-tool-head")).toContainText("3 files");
	await expect(card("bash", "--watch").locator(".ds-tool-head")).toContainText(
		/in background/i,
	);
	await expect(card("write", "bg_2").locator(".ds-tool-head")).toContainText(
		"Sent input to",
	);
	await expect(card("web_fetch")).toHaveClass(/is-error/);
	await expect(
		card("mcp__issue-desk__label_issue").locator(".ds-args"),
	).toContainText("PARSE-7");
	await expect(conv.getByText(/Wrote\s+(xd|proc):\/\//)).toHaveCount(0);
});
