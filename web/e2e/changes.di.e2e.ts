import { childChangesTest } from "./child-changes.shared.ts";
import { agentId, expect, test } from "./fixtures.ts";
import { isPhone, restoreMock, topPage } from "./helpers.ts";
import { contrastFailures, expectPointerCursors } from "./ui-audit.ts";

childChangesTest();

test.describe("changes", () => {
	test.afterAll(({ request }) => restoreMock(request));

	test("toggle, files, diffs, modes, and review progress", async ({
		page,
		request,
	}) => {
		const [phone, id] = [
			isPhone(),
			await agentId(request, "name=apparish-auth"),
		];
		if (phone) {
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await page.getByRole("button", { name: "Changes (7)" }).click();
			await expect(topPage(page).locator(".cv-file")).toHaveCount(7);
			expect(await contrastFailures(page, ".cv-phone *")).toEqual([]);
			await topPage(page)
				.locator(".cv-file", { hasText: "refresh.ts" })
				.first()
				.click();
			await expect(
				topPage(page).locator(".ds-diff-row.del").first(),
			).toContainText("let refreshing");
			await topPage(page).getByRole("button", { name: "Back" }).click();
			await topPage(page)
				.getByRole("radio", { name: "Branch vs base" })
				.click();
			await expect(topPage(page).locator(".cv-file")).toHaveCount(8);
			await topPage(page)
				.locator(".cv-file", { hasText: "refresh.ts" })
				.first()
				.click();
			await topPage(page)
				.getByRole("button", { name: "Mark reviewed" })
				.click();
			await page.reload();
			await expect(
				topPage(page).getByRole("button", { name: "Reviewed", exact: true }),
			).toHaveAttribute("aria-pressed", "true");
			return;
		}

		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await expect(page.getByRole("button", { name: /^Changes/ })).toContainText(
			"7",
		);
		await page.keyboard.press("ControlOrMeta+Backslash");
		const p = page.getByRole("complementary", { name: "Changes" });
		await expect(p.locator(".cv-file")).toHaveCount(7);
		await expect(p.locator(".cv-diff .ds-diff-row.add").first()).toContainText(
			"const lock = new Mutex();",
		);
		await p.locator(".cv-file", { hasText: "mutex.ts" }).click();
		await expect(p.locator(".cv-notes")).toContainText(
			"Renamed from src/util/lock.ts",
		);
		await p.getByRole("radio", { name: /Branch vs base/ }).click();
		await expect(p.locator(".cv-file")).toHaveCount(8);
		await p.getByRole("radio", { name: "Working tree" }).click();
		await p.getByRole("button", { name: "Expand all" }).click();
		await expect(p.locator(".cv-section")).toHaveCount(7);
		await p.getByRole("button", { name: "Collapse" }).click();
		await expect(p.locator(".cv-section")).toHaveCount(0);
		await p.locator(".cv-file", { hasText: "recording.json" }).click();
		await expectPointerCursors(page, "changes panel");
		expect(await contrastFailures(page, ".cv-panel *")).toEqual([]);
		await p.getByRole("button", { name: "Close changes" }).click();
		await expect(p).toHaveCount(0);

		await page.setViewportSize({ width: 2200, height: 1000 });
		await page.goto(`/#/changes/${encodeURIComponent(id)}?f=NOTES.md`);
		const handle = page.getByRole("separator", {
			name: "Resize changes panel",
		});
		await handle.focus();
		await page.keyboard.press("Home");
		await p.locator(".cv-file", { hasText: "refresh.ts" }).first().click();
		await expect(p.locator(".cv-diff.split")).toBeVisible();
	});
});

test("changes panel keeps the conversation readable at 1100 px (DF-01)", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "the phone has no split");
	const id = await agentId(request, "name=apparish-auth");
	await page.setViewportSize({ width: 1100, height: 720 });
	await page.goto(`/#/changes/${encodeURIComponent(id)}`);
	const panel = page.getByRole("complementary", { name: "Changes" });
	await expect(panel.locator(".cv-file").first()).toBeVisible();
	const conversation = await page.locator(".cv-conversation").boundingBox();
	const box = await panel.boundingBox();
	expect(conversation!.width).toBeGreaterThanOrEqual(400);
	expect(box!.x + box!.width).toBeLessThanOrEqual(1100);
	await panel.getByRole("button", { name: "Close changes" }).click();
	await expect(panel).toHaveCount(0);
});

test("quote diff range, directly opened file, and subagent workspace file", async ({
	page,
}) => {
	const auth = await agentId(page.request, "name=apparish-auth");
	await page.goto(`/#/a/${encodeURIComponent(auth)}`);
	const input = page
		.getByRole("textbox", { name: "Message", exact: true })
		.last();
	await input.fill("Please review");
	await page
		.getByRole("button", { name: /^Changes/ })
		.first()
		.click();
	await page.locator(".cv-file").filter({ hasText: "mutex.ts" }).last().click();
	await page
		.getByRole("button", { name: "Review old line 1", exact: true })
		.last()
		.click();
	const form = page.getByRole("form", { name: "Review lines" }).last();
	await form.getByRole("spinbutton", { name: "Last review line" }).fill("2");
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(input).toHaveValue(
		/Please review\n\nsrc\/util\/lock\.ts:1-2 \(working tree, before\)/,
	);

	const omp = await agentId(page.request, "name=omp@apparish");
	await page.goto(
		`/#/file/${encodeURIComponent(omp)}?path=src%2Fauth%2Frefresh.ts&line=7`,
	);
	await page
		.getByRole("button", { name: "Review lines", exact: true })
		.last()
		.click();
	await form.getByRole("button", { name: "Choose another chat" }).click();
	await form
		.getByRole("combobox", { name: "Destination chat" })
		.selectOption(auth);
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(auth)}$`));
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }).last(),
	).toHaveValue(/^Please review[\s\S]*src\/auth\/refresh\.ts:7 \(File\)/);
});
