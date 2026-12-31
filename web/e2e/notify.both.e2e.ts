import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone, mockRealtime } from "./helpers.ts";

async function fakeSubscription(page: Page, endpoint: string) {
	await page.addInitScript((ep) => {
		Object.defineProperty(navigator, "standalone", {
			value: true,
			configurable: true,
		});
		if (!("PushManager" in window))
			Object.defineProperty(window, "PushManager", { value: class {} });
		Object.defineProperty(window, "Notification", {
			value: { permission: "granted" },
			configurable: true,
		});
		const sub = {
			endpoint: ep,
			unsubscribe: async () => true,
			toJSON: () => ({ endpoint: ep, keys: {} }),
		};
		Object.defineProperty(navigator.serviceWorker, "getRegistration", {
			value: async () => ({
				pushManager: { getSubscription: async () => sub },
			}),
		});
	}, endpoint);
}

async function openPushSettings(page: Page) {
	if (isPhone()) {
		await page.evaluate(() => (location.hash = "#/settings"));
		await page
			.getByRole("button", { name: "Notifications", exact: true })
			.click();
		return;
	}
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.getByRole("navigation", { name: "Settings sections" })
		.getByRole("button", { name: "Notifications", exact: true })
		.click();
}

const tap = (el: ReturnType<Page["locator"]>) =>
	isPhone() ? el.tap() : el.click();

test("activity toasts open agents and operator push settings persist", async ({
	page,
	request,
}, info) => {
	await ready(page);
	if (isPhone())
		await page.evaluate(() =>
			document.documentElement.style.setProperty("--sat", "47px"),
		);
	const id = await agentId(request, "name=apparish-auth");
	await mockRealtime(request, {
		action: "turn",
		id,
		kind: "finished",
		summary: { text: "Fixed the **login** redirect.", files: 2 },
	});
	const card = isPhone()
		? page.locator('[data-testid="agent-alert-banner"]')
		: page.locator("[data-sonner-toast]");
	await expect(card).toContainText("apparish-auth finished");
	if (isPhone())
		await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
	if (isPhone())
		await expect
			.poll(() =>
				card.evaluate((el) => {
					const box = el.getBoundingClientRect();
					const centered = Array.from(
						el.querySelectorAll(".cw-alert-body,.cw-alert-show"),
					).every((node) => {
						const r = node.getBoundingClientRect();
						return Math.abs(r.y + r.height / 2 - box.y - box.height / 2) < 2;
					});
					return centered && Math.abs(box.top - 53) < 2;
				}),
			)
			.toBe(true);
	if (isPhone()) {
		const viewport = page.viewportSize()!;
		for (const width of [viewport.width, 430, viewport.width]) {
			if (width !== page.viewportSize()?.width)
				await page.setViewportSize({ ...viewport, width });
			const box = (await card.boundingBox())!;
			expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(1);
			expect(box.width).toBeCloseTo(Math.min(width - 24, 416), 0);
		}
	}
	await tap(
		card.getByRole("button", { name: isPhone() ? "Show" : "Open agent" }),
	);
	await expect(page).toHaveURL(new RegExp(`#/a/${encodeURIComponent(id)}$`));

	await page.evaluate(() => (location.hash = "#/"));
	if (!isPhone())
		await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();
	await expect(card).toHaveCount(0);
	await mockRealtime(request, {
		action: "turn",
		id,
		kind: "failed",
		summary: { error: "API Error: 529 overloaded_error" },
	});
	await expect(card).toContainText("The model service is overloaded.");
	await page.evaluate(
		(a) => (location.hash = `#/a/${encodeURIComponent(a)}`),
		id,
	);
	await expect(card).toHaveCount(0);

	const endpoint = `https://web.push.apple.com/e2e-${info.project.name}-${Date.now()}`;
	await mockRealtime(request, { action: "push-subscription", endpoint });
	await fakeSubscription(page, endpoint);
	await ready(page);
	await openPushSettings(page);
	const interval = page.getByRole("combobox", {
		name: "Combine notifications every",
	});
	await expect(interval).toHaveValue("3");
	const schedule = page.getByRole("switch", {
		name: "Limit delivery to a schedule",
		exact: true,
	});
	await expect(schedule).toBeChecked();
	const monday = page.getByRole("button", { name: "Monday", exact: true });
	const saturday = page.getByRole("button", { name: "Saturday", exact: true });
	await expect(monday).toHaveAttribute("aria-pressed", "true");
	await expect(saturday).toHaveAttribute("aria-pressed", "false");
	await tap(saturday);
	await expect(saturday).toHaveAttribute("aria-pressed", "true");
	await tap(monday);
	await expect(monday).toHaveAttribute("aria-pressed", "false");
	const start = page.getByLabel("Send from");
	await expect(start).toHaveValue("09:00");
	const end = page.getByLabel("Send until");
	await expect(end).toHaveValue("17:00");
	await start.fill("21:00");
	await expect(start).toHaveValue("21:00");
	await end.fill("06:30");
	// A time saves when the user leaves the field.
	await end.blur();
	const zone = page.getByRole("combobox", { name: "Time zone" });
	await expect(zone).toHaveValue("device");
	await zone.selectOption("UTC");
	await interval.selectOption("5");
	await expect(interval).toHaveValue("5");
	const cmd = page.getByRole("switch", {
		name: "Shell command approvals",
		exact: true,
	});
	const previews = page.getByRole("switch", {
		name: "Show lock-screen previews",
	});
	await expect(previews).toBeChecked();
	await tap(previews);
	await expect(cmd).not.toBeChecked();
	await tap(cmd);
	await expect(cmd).toBeChecked();
	await ready(page);
	await openPushSettings(page);
	await expect(zone).toHaveValue("UTC");
	await expect(monday).toHaveAttribute("aria-pressed", "false");
	await expect(saturday).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByText("Delivery ends the next day.")).toBeVisible();
	await expect(start).toHaveValue("21:00");
	await expect(interval).toHaveValue("5");
	await expect(end).toHaveValue("06:30");
	await expect(previews).not.toBeChecked();
	await expect(cmd).toBeChecked();
	await zone.selectOption("device");
	await tap(schedule);
	await expect(zone).toBeHidden();
	await ready(page);
	await openPushSettings(page);
	await expect(schedule).not.toBeChecked();
	await tap(schedule);
	await expect(zone).toHaveValue("device");
	await expect(start).toHaveValue("21:00");
	await expect(end).toHaveValue("06:30");
});

test("a delivery time can be typed one digit at a time", async ({
	page,
	request,
}, info) => {
	test.skip(isPhone(), "the phone uses a time picker");
	const endpoint = `https://web.push.apple.com/typed-${info.project.name}-${Date.now()}`;
	await mockRealtime(request, { action: "push-subscription", endpoint });
	await fakeSubscription(page, endpoint);
	await ready(page);
	await openPushSettings(page);
	const start = page.getByLabel("Send from");
	await expect(start).toHaveValue("09:00");
	// The hour is the first part of the field.
	const box = (await start.boundingBox())!;
	await start.click({ position: { x: 16, y: box.height / 2 } });
	// 11 is the same hour in a 12-hour and in a 24-hour field.
	await page.keyboard.press("1");
	await page.waitForTimeout(300);
	await page.keyboard.press("1");
	await expect(start).toBeFocused();
	const saved = page.waitForRequest(
		(r) => /push/.test(r.url()) && !!r.postData()?.includes("11:00"),
	);
	await page.getByLabel("Send until").focus();
	await saved;
	await expect(page.getByLabel("Send until")).toBeFocused();
	await expect(start).toHaveValue("11:00");
	await ready(page);
	await openPushSettings(page);
	await expect(start).toHaveValue("11:00");
});
