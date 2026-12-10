import { agentId, expect, test } from "./fixtures.ts";
import {
	expectNoHorizontalOverflow,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";
import { refreshControls } from "./live.shared.ts";
import { untitledIconControls } from "./ui-audit.ts";

test.describe("Multi-pane workspace splits & PTY terminal (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("multi-pane split open, layouts, resize, add, maximize/restore, reload persistence, and viewport overflow", async ({
		page,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`/#/a/${encodeURIComponent(authId)}`);
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);

		// Open 2-pane split from SessionHeader.
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Split" })
			.click();
		await expect(page.locator(".d-split-bar")).toBeVisible();
		await expect(page.locator(".d-split-pane")).toHaveCount(2);

		// Drag horizontal split resizer and confirm pane width changes.
		const firstPane = page.locator(".d-split-pane").first();
		const beforeBox = await firstPane.boundingBox();
		expect(beforeBox).toBeTruthy();
		const resizer = page.locator(".d-split-grid .d-split-resizer").first();
		const rBox = await resizer.boundingBox();
		expect(rBox).toBeTruthy();
		await page.mouse.move(
			rBox!.x + rBox!.width / 2,
			rBox!.y + rBox!.height / 2,
		);
		await page.mouse.down();
		await page.mouse.move(rBox!.x + 110, rBox!.y + rBox!.height / 2, {
			steps: 5,
		});
		await page.mouse.up();
		const afterBox = await firstPane.boundingBox();
		expect(afterBox!.width).toBeGreaterThan(beforeBox!.width + 40);

		// Switch layouts: Stacked, Grid, Side by side.
		await page.getByRole("button", { name: "Stacked" }).click();
		await expect(page.locator(".d-split-grid.is-vertical")).toBeVisible();
		await page.getByRole("button", { name: "Grid" }).click();
		await expect(page.locator(".d-split-grid")).toBeVisible();
		await page.getByRole("button", { name: "Side by side" }).click();
		await expect(page.locator(".d-split-grid.is-horizontal")).toBeVisible();

		// Add a 3rd pane and verify Grid renders 2 rows cleanly too.
		await page.getByRole("button", { name: "Add pane" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		await page.getByRole("button", { name: "Grid" }).click();
		await expect(page.locator(".d-split-row")).toHaveCount(2);

		// Maximize and restore a pane.
		await page
			.locator(".d-split-pane")
			.first()
			.getByRole("button", { name: "Maximize pane" })
			.click();
		await expect(page.locator(".d-split-pane")).toHaveCount(1);
		await page.getByRole("button", { name: "Restore pane" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);

		expect(await untitledIconControls(page)).toEqual([]);
		expect(await refreshControls(page)).toEqual([]);

		// Reload page and confirm persisted layout & panes.
		await page.reload();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		await expect(page.locator(".d-split-row")).toHaveCount(2);

		for (const vp of [
			VIEWPORTS.desktop,
			VIEWPORTS.laptop,
			{ width: 1180, height: 820 },
		]) {
			await page.setViewportSize(vp);
			await expectNoHorizontalOverflow(page);
		}

		// Right-click agent in tree to open in split (adds 4th), then exit split.
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.locator('[data-node="m:studio/p:apparish"] .chev').click();
		const treeAgent = page
			.locator(".d-row.agent")
			.filter({ hasText: "codex@apparish" })
			.first();
		await treeAgent.click({ button: "right" });
		await page.getByRole("menuitem", { name: "Open in split pane" }).click();
		await expect(page.locator(".d-split-pane")).toHaveCount(4);

		await page.getByRole("button", { name: "Exit split" }).click();
		await expect(page.locator(".d-split-bar")).toHaveCount(0);
	});

	test("integrated PTY terminal open, ANSI output, commands, Ctrl+C, clear, resize, close, and Ctrl+` toggle", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);

		await page
			.locator(".session-header")
			.getByRole("button", { name: "Terminal" })
			.click();
		const drawer = page.locator(".d-term-drawer");
		await expect(drawer).toBeVisible();
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar terminal ready (shell) — apparish-auth",
		);
		await expect(drawer.locator(".ansi-fg-2").first()).toHaveText("pulsar");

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
		const termResizer = drawer.getByRole("separator", {
			name: "Resize terminal",
		});
		const trBox = (await termResizer.boundingBox())!;
		await page.mouse.move(
			trBox.x + trBox.width / 2,
			trBox.y + trBox.height / 2,
		);
		await page.mouse.down();
		await page.mouse.move(trBox.x + trBox.width / 2, trBox.y - 90, {
			steps: 5,
		});
		await page.mouse.up();
		const afterH = (await drawer.boundingBox())!.height;
		expect(afterH).toBeGreaterThan(beforeH + 50);

		expect(await untitledIconControls(page)).toEqual([]);
		expect(await refreshControls(page)).toEqual([]);

		const delReq = page.waitForRequest(
			(req) =>
				req.method() === "DELETE" &&
				/\/api\/v1\/terminals\/term_/.test(req.url()),
		);
		await drawer.getByRole("button", { name: "Close terminal" }).click();
		await delReq;
		await expect(drawer).toHaveCount(0);

		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toBeVisible();
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar terminal ready",
		);
		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toHaveCount(0);
	});
});
