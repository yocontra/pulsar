import { agentId, describe, expect, test } from "./fixtures.ts";
import { isPhone, restoreMock } from "./helpers.ts";

describe("changes", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("toggle, files, diffs, modes, and review progress", async ({
		browser,
		screen,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await browser.goto(`/#/a/${encodeURIComponent(id)}`);
		const phone = await isPhone(browser);
		if (phone) {
			await screen.getByRole("button", { name: "Changes (7)" }).click();
			await expect(browser.locator(".cv-file")).toHaveCount(7);
			await browser
				.locator(".cv-file")
				.filter({ hasText: "refresh.ts" })
				.first()
				.click();
			await expect(browser.locator(".ds-diff-row.del").first()).toContainText(
				"let refreshing",
			);
			await screen.getByRole("button", { name: "Back" }).click();
			await screen.getByRole("radio", { name: "Branch vs base" }).click();
			await expect(browser.locator(".cv-file")).toHaveCount(8);
			await browser
				.locator(".cv-file")
				.filter({ hasText: "refresh.ts" })
				.first()
				.click();
			await screen.getByRole("button", { name: "Mark reviewed" }).click();
			await browser.reload();
			await expect(
				screen.getByRole("button", { name: "Reviewed" }),
			).toHaveAttribute("aria-pressed", "true");
			return;
		}

		await expect(
			screen.getByRole("button", { name: /^Changes/ }),
		).toContainText("7");
		await browser.keyboard.press("ControlOrMeta+Backslash");
		const p = screen.getByRole("complementary", { name: "Changes" });
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-file'),
		).toHaveCount(7);
		await expect(
			browser
				.locator('aside[aria-label="Changes"] .cv-diff .ds-diff-row.add')
				.first(),
		).toContainText("const lock = new Mutex();");
		await browser
			.locator('aside[aria-label="Changes"] .cv-file')
			.filter({ hasText: "mutex.ts" })
			.click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-notes'),
		).toContainText("Renamed from src/util/lock.ts");
		await p.getByRole("radio", { name: /Branch vs base/ }).click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-file'),
		).toHaveCount(8);
		await p.getByRole("radio", { name: "Working tree" }).click();
		await p.getByRole("button", { name: "Expand all" }).click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-section'),
		).toHaveCount(7);
		await p.getByRole("button", { name: "Collapse" }).click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-section'),
		).toHaveCount(0);
		await p.getByRole("button", { name: "Close changes" }).click();
		await expect(p).toHaveCount(0);

		await browser.setViewport({ width: 2200, height: 1000 });
		await browser.goto(`/#/changes/${encodeURIComponent(id)}?f=NOTES.md`);
		const handle = screen.getByRole("separator", {
			name: "Resize changes panel",
		});
		await handle.focus();
		await browser.keyboard.press("Home");
		await browser
			.locator('aside[aria-label="Changes"] .cv-file')
			.filter({ hasText: "refresh.ts" })
			.first()
			.click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-diff.split'),
		).toBeVisible();
	});

	test("quote diff range, directly opened file, and destination chat", async ({
		browser,
		screen,
		request,
	}) => {
		const auth = await agentId(request, "name=apparish-auth");
		await browser.goto(`/#/a/${encodeURIComponent(auth)}`);
		const input = screen.getByRole("textbox", { name: "Message" }).last();
		await input.fill("Please review");
		await screen
			.getByRole("button", { name: /^Changes/ })
			.first()
			.click();
		await browser
			.locator(".cv-file")
			.filter({ hasText: "mutex.ts" })
			.last()
			.click();
		await screen
			.getByRole("button", { name: "Review old line 1" })
			.last()
			.click();
		const form = screen.getByRole("form", { name: "Review lines" }).last();
		await form.getByRole("spinbutton", { name: "Last review line" }).fill("2");
		await form.getByRole("button", { name: "Add to chat" }).click();
		await expect(input).toHaveValue(
			/Please review\n\nsrc\/util\/lock\.ts:1-2 \(working tree, before\)/,
		);

		const omp = await agentId(request, "name=omp@apparish");
		await browser.goto(
			`/#/file/${encodeURIComponent(omp)}?path=src%2Fauth%2Frefresh.ts&line=7`,
		);
		await screen.getByRole("button", { name: "Review lines" }).last().click();
		await form.getByRole("button", { name: "Choose another chat" }).click();
		await form
			.getByRole("combobox", { name: "Destination chat" })
			.selectOption({ value: auth });
		await form.getByRole("button", { name: "Add to chat" }).click();
		await expect(browser).toHaveURL(new RegExp(`${encodeURIComponent(auth)}$`));
		await expect(
			screen.getByRole("textbox", { name: "Message" }).last(),
		).toHaveValue(/^Please review[\s\S]*src\/auth\/refresh\.ts:7 \(File\)/);
	});
});
