import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { isPhone, mockRealtime } from "./helpers.ts";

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
		await page.evaluate(() => (location.hash = "#/settings"));
		return page.getByRole("region", { name: "Agent activity" });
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

test("finished/failed agent toasts open agent and Agent activity settings persist", async ({
	page,
	request,
}, info) => {
	const phone = isPhone();
	await ready(page);
	const id = await agentId(request, "name=apparish-auth");
	await mockRealtime(request, {
		action: "turn",
		id,
		kind: "finished",
		summary: { text: "Fixed the **login** redirect.", files: 2 },
	});
	const card = page.locator("[data-sonner-toast]");
	await expect(card).toContainText("apparish-auth finished");
	await tap(card.getByRole("button", { name: "Open agent" }));
	await expect(page).toHaveURL(new RegExp(`#/a/${encodeURIComponent(id)}$`));

	await page.evaluate(() => (location.hash = "#/"));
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
	const section = await openSettings(page, phone);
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
	} else
		await section
			.getByRole("combobox", { name: "When an agent finishes or fails" })
			.selectOption("both");
	expect((await saved).postDataJSON()).toMatchObject({
		endpoint,
		turns: "both",
	});

	const cmd = page.waitForResponse(
		(res) =>
			res.url().endsWith("/api/v1/push/settings") &&
			res.request().postDataJSON()?.commandApprovals === true,
	);
	await tap(
		phone
			? section.getByText("Command approval notifications", { exact: true })
			: section.getByRole("switch", { name: "Command approval notifications" }),
	);
	expect(await (await cmd).json()).toMatchObject({ commandApprovals: true });
});
