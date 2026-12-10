import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { refreshControls } from "./live.shared.ts";
import { untitledIconControls } from "./ui-audit.ts";

async function withMockSession(page: Page, request: APIRequestContext) {
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await ready(page);
	const res = await request.post("/api/v1/__mock/session", {
		headers: { "X-Pulsar": "1" },
	});
	expect(res.ok()).toBe(true);
	const { token } = (await res.json()) as { token: string };
	await page.evaluate((t) => {
		(
			window as unknown as {
				__pulsarE2E: { setSessionToken: (token: string) => void };
			}
		).__pulsarE2E.setSessionToken(t);
	}, token);
}

async function expectNoHorizontalOverflow(page: Page) {
	const dims = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
	expect(dims.scroll).toBeLessThanOrEqual(dims.client);
}

test.describe("M3 desktop multi-pane splits & integrated PTY terminal", () => {
	test.afterEach(async ({ request }) => {
		await request.post("/api/v1/__mock/realtime", {
			headers: { "X-Pulsar": "1" },
			data: { action: "restore" },
		});
	});

	test("multi-pane split open, layouts, resize, add, maximize/restore, reload persistence, and viewport overflow", async ({
		page,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize({ width: 1440, height: 900 });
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

		// Verify title & refresh-control audits while split workspace is open.
		expect(await untitledIconControls(page)).toEqual([]);
		expect(await refreshControls(page)).toEqual([]);

		// Reload page and confirm persisted layout & panes.
		await page.reload();
		await expect(page.locator(".d-split-pane")).toHaveCount(3);
		await expect(page.locator(".d-split-row")).toHaveCount(2);

		// Check zero horizontal overflow at 1440x900, 1280x800, 1180x820.
		for (const [w, h] of [
			[1440, 900],
			[1280, 800],
			[1180, 820],
		] as const) {
			await page.setViewportSize({ width: w, height: h });
			await expectNoHorizontalOverflow(page);
		}

		// Right-click agent in tree to open in split (when 3 panes -> adds 4th), then exit split.
		await page.setViewportSize({ width: 1440, height: 900 });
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

	test("integrated PTY terminal open, ANSI output, interactive commands, Ctrl+C, clear, resize, close, and Ctrl+` toggle", async ({
		page,
		request,
	}) => {
		await withMockSession(page, request);
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, authId);
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);

		// Open Terminal from SessionHeader.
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

		// Type interactive command and observe live streamed output.
		await drawer.locator(".d-term-screen").click();
		await page.keyboard.type("echo pulsar-m3-pty");
		await page.keyboard.press("Enter");
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar-m3-pty",
		);

		// Ctrl+C toolbar button sends \x03 and renders ^C.
		await drawer.getByRole("button", { name: "Ctrl+C" }).click();
		await expect(drawer.locator(".d-term-lines")).toContainText("^C");

		// Clear toolbar button clears buffer.
		await drawer.getByRole("button", { name: "Clear" }).click();
		await expect(drawer.locator(".d-term-lines")).not.toContainText(
			"pulsar-m3-pty",
		);

		// Drag height resizer upward to increase terminal height.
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

		// Audit icon controls and refresh controls while terminal is open.
		expect(await untitledIconControls(page)).toEqual([]);
		expect(await refreshControls(page)).toEqual([]);

		// Close drawer and verify DELETE /api/v1/terminals/:termId is called.
		const delReq = page.waitForRequest(
			(req) =>
				req.method() === "DELETE" &&
				/\/api\/v1\/terminals\/term_/.test(req.url()),
		);
		await drawer.getByRole("button", { name: "Close terminal" }).click();
		await delReq;
		await expect(drawer).toHaveCount(0);

		// Ctrl+` toggles terminal drawer open and closed.
		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toBeVisible();
		await expect(drawer.locator(".d-term-lines")).toContainText(
			"pulsar terminal ready",
		);
		await page.keyboard.press("Control+Backquote");
		await expect(drawer).toHaveCount(0);
	});
});
