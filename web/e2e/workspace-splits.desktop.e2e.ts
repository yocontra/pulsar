import { agentId, expect, test } from "./fixtures.ts";
import {
	expectNoHorizontalOverflow,
	refreshControls,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";
import { untitledIconControls } from "./ui-audit.ts";

test.describe("Multi-pane workspace splits & PTY terminal (desktop)", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("multi-pane split layouts, resize, maximize/restore, reload persistence, and exit", async ({
		page,
		request,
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
		const beforeBox = (await firstPane.boundingBox())!;
		const rBox = (await page
			.locator(".d-split-grid .d-split-resizer")
			.first()
			.boundingBox())!;
		await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
		await page.mouse.down();
		await page.mouse.move(rBox.x + 110, rBox.y + rBox.height / 2, { steps: 5 });
		await page.mouse.up();
		expect((await firstPane.boundingBox())!.width).toBeGreaterThan(
			beforeBox.width + 40,
		);

		await page.getByRole("button", { name: "Stacked" }).click();
		await expect(page.locator(".d-split-grid.is-vertical")).toBeVisible();
		await page.getByRole("button", { name: "Add pane" }).click();
		await page.getByRole("button", { name: "Grid" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		await expect(page.locator(".d-split-row")).toHaveCount(2);

		await firstPane.getByRole("button", { name: "Maximize pane" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(1);
		await page.getByRole("button", { name: "Restore pane" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);

		expect(await untitledIconControls(page)).toEqual([]);
		expect(await refreshControls(page)).toEqual([]);

		await page.reload();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		for (const vp of [VIEWPORTS.desktop, VIEWPORTS.laptop]) {
			await page.setViewportSize(vp);
			await expectNoHorizontalOverflow(page);
		}
		await page.getByRole("button", { name: "Exit split" }).click();
		await expect(page.locator(".d-split-bar")).toHaveCount(0);
	});

	test("integrated PTY terminal open, input, Ctrl+C, clear, resize, and Ctrl+` toggle", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Terminal" })
			.click();
		const drawer = page.locator(".d-term-drawer");
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar terminal ready (shell) — apparish-auth",
		);
		await drawer.locator(".d-term-screen").click();
		await page.keyboard.type("echo pulsar-splits-pty", { delay: 15 });
		await page.keyboard.press("Enter");
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar-splits-pty",
		);
		await drawer.getByRole("button", { name: "Ctrl+C" }).click();
		await expect(drawer.locator(".d-term-lines")).toContainText("^C");
		await drawer.getByRole("button", { name: "Clear" }).click();
		await expect(drawer.locator(".d-term-lines")).not.toContainText(
			"pulsar-splits-pty",
		);

		const beforeH = (await drawer.boundingBox())!.height;
		const trBox = (await drawer
			.getByRole("separator", { name: "Resize terminal" })
			.boundingBox())!;
		await page.mouse.move(
			trBox.x + trBox.width / 2,
			trBox.y + trBox.height / 2,
		);
		await page.mouse.down();
		await page.mouse.move(trBox.x + trBox.width / 2, trBox.y - 90, {
			steps: 5,
		});
		await page.mouse.up();
		expect((await drawer.boundingBox())!.height).toBeGreaterThan(beforeH + 50);

		const delReq = page.waitForRequest(
			(r) =>
				r.method() === "DELETE" && /\/api\/v1\/terminals\/term_/.test(r.url()),
		);
		await drawer.getByRole("button", { name: "Close terminal" }).click();
		await delReq;
		await expect(drawer).toHaveCount(0);
		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toBeVisible();
		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toHaveCount(0);
	});
});
