import {
	agentId,
	describe,
	expect,
	localhostBase,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { isPhone, mockRealtime, restoreMock } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

describe("phone home and navigation", {
	tags: ["phone", "phone-only", "ios"],
}, () => {
	test("home chrome, search filter, ids list, and tab navigation", async ({
		browser,
		screen,
		request,
	}) => {
		await ready(browser);
		test.skip(!(await isPhone(browser)), "phone layout only");
		await expect(
			screen.getByRole("button", { name: "New agent" }),
		).toBeVisible();
		await screen.getByRole("button", { name: "Search agents" }).click();
		const field = screen.getByLabel("Search agents and messages");
		await expect(
			browser.locator(".p-home-search .k-searchbar input"),
		).toHaveAttribute("id", "p-home-q");
		await field.fill("apparish");
		await expect(
			screen
				.getByTestId("wall-tile")
				.filter({ hasText: "apparish-auth" })
				.first(),
		).toBeVisible();
		await screen.getByRole("button", { name: "Clear search" }).click();
		await expect(field).toHaveValue("");
		await field.fill("apparish");
		await field.press("Escape");
		await expect(field).toHaveValue("");

		await screen.getByTestId("tab-needs").click();
		await expect(browser).toHaveURL(/#\/needs$/);

		const ids = [
			await agentId(request, "name=apparish-auth"),
			await agentId(request, "name=codex@apparish"),
		];
		await browser.evaluate((list) => {
			location.hash = `#/ids?ids=${list.map(encodeURIComponent).join(",")}`;
			return null;
		}, ids);
		await expect(
			browser.locator("ion-nav > .ion-page:last-child ion-title").first(),
		).toHaveText("2 Agents");
		const list = screen.getByRole("region", { name: "Agents" });
		await expect(list.getByRole("button")).toHaveCount(2);
		await expect(screen.getByTestId("ids-footer")).toHaveText("2 agents");
		await list.getByRole("button").first().click();
		await expect(browser).toHaveURL(/#\/a\//);
		await expect(browser.locator(".transcript")).toBeVisible();

		await browser.goto("/");
		await expect(screen.getByTestId("wall-tile").first()).toBeVisible();
		await screen.getByRole("tab", { name: "Projects" }).click();
		await expect(
			browser.locator('[data-testid="agent-wall"] section.cw-group').first(),
		).toBeVisible();
	});

	test("pin and unpin an agent from its long-press menu", async ({
		browser,
		screen,
	}) => {
		await browser.setViewport({ width: 375, height: 812 });
		await ready(browser);
		test.skip(!(await isPhone(browser)), "phone layout only");
		await expect(screen.getByTestId("wall-tile").first()).toBeVisible();
		const tip = screen.getByRole("button", { name: "Dismiss tip" });
		if (await tip.count()) await tip.tap();
		const pinned = screen.getByRole("region", { name: "Pinned" });
		const idle = screen
			.getByRole("region", { name: "Done" })
			.getByTestId("wall-tile")
			.first();
		const id = (await idle.getAttribute("data-agent"))!;
		const one = browser.locator(
			`[data-testid="wall-tile"][data-agent="${id}"]`,
		);
		await expect(pinned).toHaveCount(0);
		await browser.evaluate((agent) => {
			const el = document.querySelector(
				`[data-testid="wall-tile"][data-agent="${agent}"]`,
			);
			if (!el) return null;
			const box = el.getBoundingClientRect();
			const ev = new Event("touchstart", { bubbles: true });
			Object.defineProperty(ev, "touches", {
				value: [
					{ clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 },
				],
			});
			el.dispatchEvent(ev);
			return null;
		}, id);
		const sheet = screen.getByTestId("actions");
		await expect(sheet).toBeVisible();
		await browser.evaluate((agent) => {
			const el = document.querySelector(
				`[data-testid="wall-tile"][data-agent="${agent}"]`,
			);
			el?.dispatchEvent(new Event("touchend", { bubbles: true }));
			return null;
		}, id);
		await sheet.getByRole("button", { name: "Pin" }).tap();
		await expect(
			browser
				.locator(
					`[aria-label="Pinned"] [data-agent="${id}"], section:has(h2:has-text("Pinned")) [data-agent="${id}"]`,
				)
				.first(),
		).toBeVisible();
		await expect(one).toHaveCount(1);

		await browser.reload();
		await expect(
			browser
				.locator(
					`[aria-label="Pinned"] [data-agent="${id}"], section:has(h2:has-text("Pinned")) [data-agent="${id}"]`,
				)
				.first(),
		).toBeVisible();
		await browser.evaluate((agent) => {
			const el = document.querySelector(
				`[data-testid="wall-tile"][data-agent="${agent}"]`,
			);
			if (!el) return null;
			const box = el.getBoundingClientRect();
			const ev = new Event("touchstart", { bubbles: true });
			Object.defineProperty(ev, "touches", {
				value: [
					{ clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 },
				],
			});
			el.dispatchEvent(ev);
			return null;
		}, id);
		await expect(sheet).toBeVisible();
		await browser.evaluate((agent) => {
			const el = document.querySelector(
				`[data-testid="wall-tile"][data-agent="${agent}"]`,
			);
			el?.dispatchEvent(new Event("touchend", { bubbles: true }));
			return null;
		}, id);
		await sheet.getByRole("button", { name: "Unpin" }).tap();
		await expect(pinned).toHaveCount(0);
		await expect(one).toHaveCount(1);
	});

	test("Prove Human approval works on phone", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		await browser.goto("/");
		test.skip(!(await isPhone(browser)), "phone layout only");
		test.skip(
			process.platform === "linux" && browser.name === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		await resetPasskeys(request);
		await softAuthenticator(browser);
		const id = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, { action: "needs-you", id, tool: "Bash" });
		try {
			await browser.goto(
				`${localhostBase(app.baseUrl)}/#/approval/${encodeURIComponent(id)}`,
			);
			await browser
				.locator(".prompt-inline .approval-card")
				.getByRole("button", {
					name: /^Allow once( · (?:Face ID|Touch ID|passkey))?$/,
				})
				.tap();
			const prove = screen.getByRole("dialog", { name: "Confirm it's you" });
			await prove.getByRole("button", { name: "Prove with passkey" }).tap();
			await expect(prove).toHaveCount(0);
			await expect(browser.locator(".prompt-outcome")).toContainText(
				/Allowed once by You · .+ on .+ · \d/,
			);
		} finally {
			await restoreMock(request);
		}
	});
});
