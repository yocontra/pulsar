import type { AgentRow } from "../src/api/types.ts";
import { agentId, describe, expect, test } from "./fixtures.ts";
import {
	allow409,
	apiGet,
	expectNoHorizontalOverflow,
	MOD,
	restoreMock,
	VIEWPORTS,
	withMockSession,
} from "./helpers.ts";

describe("Multi-pane workspace splits & PTY terminal (desktop)", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("split layouts, resize, maximize/restore, reload persistence, and PTY terminal", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await browser.setViewport(VIEWPORTS.desktop);
		await browser.goto(`/#/a/${encodeURIComponent(authId)}`);
		await expect(browser.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
		await browser
			.locator(".session-header")
			.getByRole("button", { name: "Split" })
			.click();
		await expect(browser.locator(".d-split-pane")).toHaveCount(2);

		const firstPane = browser.locator(".d-split-pane").first();
		const [beforeBox, rBox] = [
			(await firstPane.boundingBox())!,
			(await browser
				.locator(".d-split-grid .d-split-resizer")
				.first()
				.boundingBox())!,
		];
		await browser.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
		await browser.mouse.down();
		await browser.mouse.move(rBox.x + 110, rBox.y + rBox.height / 2);
		await browser.mouse.up();
		const grown = (await firstPane.boundingBox())!.width - beforeBox.width;
		expect(grown).toBeGreaterThan(40);
		expect(grown).toBeLessThan(150);

		await screen.getByRole("button", { name: "Add pane" }).click();
		await screen.getByRole("button", { name: "Grid" }).click();
		await expect(browser.locator(".d-split-pane")).toHaveCount(3);
		await firstPane.getByRole("button", { name: "Maximize pane" }).click();
		await expect(browser.locator(".d-split-pane")).toHaveCount(1);
		await screen.getByRole("button", { name: "Restore pane" }).click();
		await browser.reload();
		await expect(browser.locator(".d-split-pane")).toHaveCount(3);
		await expectNoHorizontalOverflow(browser);
		await screen.getByRole("button", { name: "Exit split" }).click();

		await withMockSession(browser, request);
		await browser.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
			return null;
		}, authId);
		await browser
			.locator(".session-header")
			.getByRole("button", { name: "Terminal" })
			.click();
		const drawer = browser.locator(".d-term-drawer");
		await drawer.getByRole("button", { name: "Open a new shell" }).click();
		await expect(browser.locator(".d-term-drawer .d-term-lines")).toContainText(
			"pulsar terminal ready (shell) — apparish-auth",
		);
		await browser.locator(".d-term-drawer .d-term-screen").click();
		const url = await browser.url();
		await browser.keyboard.press("Control+u");
		expect(await browser.url()).toBe(url);
		await browser.keyboard.type("echo pulsar-splits-pty");
		await browser.keyboard.press("Enter");
		await expect(browser.locator(".d-term-drawer .d-term-lines")).toContainText(
			"pulsar-splits-pty",
		);
		await drawer.getByRole("button", { name: "Ctrl+C" }).click();
		await expect(browser.locator(".d-term-drawer .d-term-lines")).toContainText(
			"^C",
		);

		const delReq = browser.waitForRequest(
			(r) => r.method === "DELETE" && /\/api\/v1\/terminals\/term_/.test(r.url),
		);
		await drawer.getByRole("button", { name: "Close terminal" }).click();
		await delReq;
		await expect(drawer).toHaveCount(0);
		await browser.keyboard.press("Control+Backquote");
		await expect(drawer).toBeVisible();
		await expect(drawer.getByRole("alert")).toContainText("in iTerm2 on a Mac");
		allow409(errors);
	});

	test("the stop shortcut and its hints follow the active pane and your own keys", async ({
		browser,
		screen,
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
		await browser.addInitScript((p) => {
			localStorage.setItem(
				"pulsar.splits.v1",
				JSON.stringify({ panes: p, activeId: p[0]!.id, sizes: [33, 33, 34] }),
			);
		}, panes);
		await browser.goto(`/#/a/${encodeURIComponent(active.id)}`);
		await expect(browser.locator(".session-header h1")).toHaveCount(3);
		await expect(screen.getByRole("button", { name: "Stop" })).toHaveCount(2);
		const dialog = screen.getByRole("alertdialog");
		await browser.locator(".session-header h1").nth(0).click();
		await browser.keyboard.press(`${MOD}+.`);
		await expect(dialog).toHaveCount(0);
		await browser.locator(".session-header h1").nth(1).click();
		await browser.keyboard.press(`${MOD}+.`);
		await expect(dialog).toHaveCount(1);
		await expect(dialog).toContainText(first!.name);
	});

	test("shortcut hints show the keys that you chose", async ({
		browser,
		screen,
		request,
	}) => {
		await browser.addInitScript(() => {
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
		await browser.goto("/#/");
		const hints = screen.getByRole("region", { name: "Keyboard shortcuts" });
		await expect(hints).toContainText(/J\s*Search or ask/);
		await expect(hints).toContainText(/F\s*Filter/);
		await expect(hints).toContainText(/Q\s*Next waiting/);
		await expect(hints).toContainText(/H\s*All shortcuts/);
		const { items } = await apiGet<{ items: AgentRow[] }>(
			request,
			"/api/v1/agents?selector=*&limit=100",
		);
		const busy = items.find((a) => a.state === "busy" && a.canStop)!;
		await browser.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
			return null;
		}, busy.id);
		await expect(
			browser.locator(".session-header").getByRole("button", { name: "Stop" }),
		).toHaveAttribute("title", /Y/);
	});
});
