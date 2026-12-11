import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, mockRealtime } from "./helpers.ts";

async function fakeSubscription(page: Page, endpoint: string) {
	await page.addInitScript((ep) => {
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

async function openSettings(page: Page, phone: boolean) {
	if (phone) {
		await page.evaluate(() => {
			location.hash = "#/settings";
		});
		const group = page.getByRole("region", { name: "Agent activity" });
		await expect(group).toBeVisible();
		return group;
	}
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.getByRole("navigation", { name: "Settings sections" })
		.getByRole("button", { name: "Agent activity" })
		.click();
	return page.locator('section[aria-labelledby="set-x-agent-activity"]');
}

const tap = (el: ReturnType<Page["locator"]>) =>
	isPhone() ? el.tap() : el.click();

test("finished/failed agent toasts open agent or suppress on-screen", async ({
	page,
	request,
}) => {
	await ready(page);
	const id = await agentId(request, "name=apparish-auth");
	const { ref } = await mockRealtime(request, {
		action: "turn",
		id,
		kind: "finished",
		summary: { text: "Fixed the **login** redirect.", files: 2 },
	});
	expect(
		await apiGet<{ agentId: string }>(request, `/api/v1/push/turns/${ref}`),
	).toEqual({
		agentId: id,
	});
	const card = page.locator("[data-sonner-toast]");
	await expect(card).toContainText("apparish-auth finished");
	await expect(card).toContainText("2 files changed");
	await tap(card.getByRole("button", { name: "Open agent" }));
	await expect(page).toHaveURL(new RegExp(`#/a/${encodeURIComponent(id)}$`));

	await page.evaluate(() => {
		location.hash = "#/";
	});
	await mockRealtime(request, {
		action: "turn",
		id,
		kind: "failed",
		summary: { error: "API Error: 529 overloaded_error" },
	});
	await expect(card).toContainText("apparish-auth stopped with an error");
	await expect(card).toContainText("The model service is overloaded.");
	await page.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
	}, id);
	await expect(card).toHaveCount(0);
});

test("Agent activity settings persist with subscription", async ({
	page,
	request,
}, info) => {
	const phone = isPhone();
	const endpoint = `https://web.push.apple.com/e2e-${info.project.name}-${Date.now()}`;
	await mockRealtime(request, { action: "push-subscription", endpoint });
	await fakeSubscription(page, endpoint);
	await ready(page);
	let section = await openSettings(page, phone);
	const saved = page.waitForRequest(
		(r) =>
			r.url().endsWith("/api/v1/push/settings") &&
			r.postDataJSON()?.turns === "both",
	);
	if (phone) {
		await section.locator('[data-setting="agent-activity"]').tap();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "Notifications with sound" })
			.tap();
	} else {
		await section
			.getByRole("combobox", { name: "When an agent finishes or fails" })
			.selectOption("both");
	}
	expect((await saved).postDataJSON()).toMatchObject({
		endpoint,
		turns: "both",
	});

	const cmd = page.waitForResponse(
		(res) =>
			res.url().endsWith("/api/v1/push/settings") &&
			res.request().postDataJSON()?.commandApprovals === true,
	);
	const cmdControl = phone
		? section.getByText("Command approval notifications", { exact: true })
		: section.getByRole("switch", { name: "Command approval notifications" });
	await cmdControl.scrollIntoViewIfNeeded();
	await tap(cmdControl);
	expect(await (await cmd).json()).toMatchObject({ commandApprovals: true });

	await page.evaluate(() => localStorage.clear());
	await ready(page);
	section = await openSettings(page, phone);
	await expect(
		section.getByRole(phone ? "checkbox" : "switch", {
			name: "Command approval notifications",
		}),
	).toBeChecked();
});

test("notifications without a subscription explain why", async ({
	page,
}, info) => {
	const phone = isPhone();
	await ready(page);
	const section = await openSettings(page, phone);
	if (phone) {
		await section.locator('[data-setting="agent-activity"]').tap();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "Notifications only" })
			.tap();
		await expect(section.getByRole("alert")).toContainText(
			info.project.name === "android"
				? "Sound only still works"
				: "Home Screen",
		);
		return;
	}
	const select = section.getByRole("combobox", {
		name: "When an agent finishes or fails",
	});
	await select.selectOption("notify");
	await expect(section.getByRole("alert")).toContainText(
		"Sound only still works",
	);
});
