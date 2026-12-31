import { agentId, expect, test } from "./fixtures.ts";
import {
	allow409,
	expectNoHorizontalOverflow,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";

test.describe("Multi-pane workspace splits & PTY terminal (desktop)", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("split layouts, resize, maximize/restore, reload persistence, and PTY terminal", async ({
		page,
		request,
		errors,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`/#/a/${encodeURIComponent(authId)}`);
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Split" })
			.click();
		await expect(page.locator(".d-split-pane")).toHaveCount(2);

		const firstPane = page.locator(".d-split-pane").first();
		const [beforeBox, rBox] = [
			(await firstPane.boundingBox())!,
			(await page
				.locator(".d-split-grid .d-split-resizer")
				.first()
				.boundingBox())!,
		];
		await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
		await page.mouse.down();
		await page.mouse.move(rBox.x + 110, rBox.y + rBox.height / 2, { steps: 5 });
		await page.mouse.up();
		const grown = (await firstPane.boundingBox())!.width - beforeBox.width;
		expect(grown).toBeGreaterThan(40);
		expect(grown).toBeLessThan(150);

		await page.getByRole("button", { name: "Add pane" }).click();
		await page.getByRole("button", { name: "Grid" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		await firstPane.getByRole("button", { name: "Maximize pane" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(1);
		await page.getByRole("button", { name: "Restore pane" }).click();
		await page.reload();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		await expectNoHorizontalOverflow(page);
		await page.getByRole("button", { name: "Exit split" }).click();

		await withMockSession(page, request);
		await page.evaluate(
			(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
			authId,
		);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Terminal" })
			.click();
		const drawer = page.locator(".d-term-drawer");
		await drawer.getByRole("button", { name: "Open a new shell" }).click();
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar terminal ready (shell) — apparish-auth",
		);
		await drawer.locator(".d-term-screen").click();
		// Ctrl+U clears the shell line. It must not open the Usage page.
		const url = page.url();
		await page.keyboard.press("Control+u");
		await page.waitForTimeout(200);
		expect(page.url()).toBe(url);
		await page.keyboard.type("echo pulsar-splits-pty", { delay: 15 });
		await page.keyboard.press("Enter");
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar-splits-pty",
		);
		await drawer.getByRole("button", { name: "Ctrl+C" }).click();
		await expect(drawer.locator(".d-term-lines")).toContainText("^C");

		const delReq = page.waitForRequest(
			(r) =>
				r.method() === "DELETE" && /\/api\/v1\/terminals\/term_/.test(r.url()),
		);
		await drawer.getByRole("button", { name: "Close terminal" }).click();
		await delReq;
		await expect(drawer).toHaveCount(0);
		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toBeVisible();
		await expect(drawer.getByRole("alert")).toContainText("in iTerm2 on a Mac");
		allow409(errors);
	});
});
