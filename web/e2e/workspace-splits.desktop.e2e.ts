import type { AgentRow } from "../src/api/types.ts";
import { agentId, expect, test } from "./fixtures.ts";
import {
	allow409,
	apiGet,
	expectNoHorizontalOverflow,
	MOD,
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

	test("the stop shortcut and its hints follow the active pane and your own keys", async ({
		page,
		request,
	}) => {
		const { items } = await apiGet<{ items: AgentRow[] }>(
			request,
			"/api/v1/agents?selector=*&limit=100",
		);
		const active = items.find((a) => !a.canStop)!;
		const [first, second] = items.filter((a) => a.canStop);
		const pane = (a: AgentRow) => ({
			id: `p-${a.id}`,
			route: { view: "agent", id: a.id },
		});
		const panes = [active, first!, second!].map(pane);
		await page.addInitScript((p) => {
			localStorage.setItem(
				"pulsar.splits.v1",
				JSON.stringify({ panes: p, activeId: p[0]!.id, sizes: [33, 33, 34] }),
			);
		}, panes);
		await page.goto(`/#/a/${encodeURIComponent(active.id)}`);
		await expect(page.locator(".session-header h1")).toHaveCount(3);
		await expect(
			page.getByRole("button", { name: "Stop", exact: true }),
		).toHaveCount(2);
		const dialog = page.getByRole("alertdialog");
		await page.locator(".session-header").nth(0).locator("h1").click();
		await page.keyboard.press(`${MOD}+.`);
		await page.waitForTimeout(500);
		await expect(dialog).toHaveCount(0);
		await page.locator(".session-header").nth(1).locator("h1").click();
		await page.keyboard.press(`${MOD}+.`);
		await expect(dialog).toHaveCount(1);
		await expect(dialog).toContainText(first!.name);
	});

	test("shortcut hints show the keys that you chose", async ({
		page,
		request,
	}) => {
		await page.addInitScript(() => {
			localStorage.setItem(
				"pulsar.keybindings.v1",
				JSON.stringify({
					stopTurn: ["mod", "shift", "Y"],
					nextWaiting: ["Q"],
					focusFilter: ["F"],
					help: ["H"],
					palette: ["mod", "J"],
				}),
			);
		});
		await page.goto("/#/");
		const hints = page.getByRole("region", { name: "Keyboard shortcuts" });
		await expect(hints).toContainText(/J\s*Search or ask/);
		await expect(hints).toContainText(/F\s*Filter/);
		await expect(hints).toContainText(/Q\s*Next waiting/);
		await expect(hints).toContainText(/H\s*All shortcuts/);
		const { items } = await apiGet<{ items: AgentRow[] }>(
			request,
			"/api/v1/agents?selector=*&limit=100",
		);
		const busy = items.find((a) => a.state === "busy" && a.canStop)!;
		await page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, busy.id);
		await expect(
			page
				.locator(".session-header")
				.getByRole("button", { name: "Stop", exact: true }),
		).toHaveAttribute("title", /Y/);
	});
});
