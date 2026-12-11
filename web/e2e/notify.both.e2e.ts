import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, mockRealtime } from "./helpers.ts";

/**
 * Finish and fail notifications in the app: the in-app toast (CircleCheck or
 * CircleAlert, the push's title and body: "<agent> finished" and the first
 * sentence of its last message, "Open agent", closed once that agent opens)
 * and Settings → "Agent activity" (kept with this browser's push subscription
 * by `POST /push/settings`).
 */

async function fakeSubscription(page: Page, endpoint: string) {
	await page.addInitScript((ep) => {
		const sub = {
			endpoint: ep,
			unsubscribe: async () => true,
			toJSON: () => ({ endpoint: ep, keys: {} }),
		};
		const reg = { pushManager: { getSubscription: async () => sub } };
		Object.defineProperty(navigator.serviceWorker, "getRegistration", {
			value: async () => reg,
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
	const section = page.locator(
		'section[aria-labelledby="set-x-agent-activity"]',
	);
	await expect(section).toBeVisible();
	return section;
}

const tap = (el: ReturnType<Page["locator"]>) =>
	isPhone() ? el.tap() : el.click();

test("a finished agent shows a toast that opens it", async ({
	page,
	request,
}) => {
	await ready(page);
	const id = await agentId(request, "name=apparish-auth");
	const { ref } = await mockRealtime(request, {
		action: "turn",
		id,
		kind: "finished",
		summary: {
			text: "Fixed the **login** redirect. Then cleaned up.",
			files: 2,
		},
	});
	const opened = await apiGet<{ agentId: string }>(
		request,
		`/api/v1/push/turns/${ref}`,
	);
	expect(opened).toEqual({ agentId: id });
	const card = page.locator("[data-sonner-toast]");
	await expect(card).toHaveCount(1);
	await expect(card).toContainText("apparish-auth finished");
	await expect(card).toContainText("Fixed the login redirect.");
	await expect(card).toContainText("2 files changed");
	await expect(card).not.toContainText("cleaned up");
	await expect(card.locator("svg.lucide-circle-check")).toHaveCount(1);
	await tap(card.getByRole("button", { name: "Open agent" }));
	await expect(page).toHaveURL(new RegExp(`#/a/${encodeURIComponent(id)}$`));
	await expect(card).toHaveCount(0);
});

test("a failed agent shows an error toast; none for the agent on screen", async ({
	page,
	request,
}) => {
	await ready(page);
	const id = await agentId(request, "name=apparish-auth");
	await mockRealtime(request, {
		action: "turn",
		id,
		kind: "failed",
		summary: { error: "API Error: 529 overloaded_error" },
	});
	const card = page.locator("[data-sonner-toast]");
	await expect(card).toContainText("apparish-auth stopped with an error");
	await expect(card).toContainText(
		"The model service is overloaded. Try again soon.",
	);
	await expect(card.locator("svg.lucide-circle-alert")).toHaveCount(1);
	await page.evaluate((id) => {
		location.hash = `#/a/${encodeURIComponent(id)}`;
	}, id);
	await expect(card).toHaveCount(0);
	await mockRealtime(request, { action: "turn", id, kind: "finished" });
	await page.waitForTimeout(500);
	await expect(card).toHaveCount(0);
});

test("Agent activity settings are kept with the subscription", async ({
	page,
	request,
}, info) => {
	const phone = isPhone();
	test.setTimeout(60_000);
	const endpoint = `https://web.push.apple.com/e2e-${info.project.name}-${Date.now()}`;
	await mockRealtime(request, { action: "push-subscription", endpoint });
	await fakeSubscription(page, endpoint);
	await page.addInitScript(() => {
		class UnavailableAudioContext {
			state = "suspended";
			async resume() {
				throw new DOMException("Audio device unavailable", "InvalidStateError");
			}
		}
		Object.defineProperty(window, "AudioContext", {
			value: UnavailableAudioContext,
		});
	});
	const activityWrites: unknown[] = [];
	page.on("request", (req) => {
		if (
			req.url().endsWith("/api/v1/push/settings") &&
			req.postDataJSON()?.turns !== undefined
		)
			activityWrites.push(req.postDataJSON().turns);
	});
	await ready(page);
	const saved = () =>
		page.waitForRequest(
			(r) =>
				r.url().endsWith("/api/v1/push/settings") &&
				r.postDataJSON()?.turns === "both",
		);
	let section = await openSettings(page, phone);
	if (phone) {
		const row = section.locator('[data-setting="agent-activity"]');
		await expect(row).toContainText("Errors only");
		const req = saved();
		await row.tap();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "Notifications with sound" })
			.tap();
		expect((await req).postDataJSON()).toMatchObject({
			endpoint,
			turns: "both",
		});
		await expect(row).toContainText("Notifications with sound");
	} else {
		const select = section.getByRole("combobox", {
			name: "When an agent finishes or fails",
		});
		await expect(select).toHaveValue("errors");
		const req = saved();
		await select.selectOption("both");
		expect((await req).postDataJSON()).toMatchObject({
			endpoint,
			turns: "both",
		});
	}
	expect(activityWrites).toEqual(["both"]);
	const off = page.waitForRequest(
		(r) =>
			r.url().endsWith("/api/v1/push/settings") &&
			r.postDataJSON()?.inApp === false,
	);
	const toggle = phone
		? section.locator('[data-setting="in-app-notifications"]')
		: section.getByRole("switch", { name: "In-app notifications" });
	await tap(toggle);
	await off;
	if (phone)
		await expect(
			section.getByRole("checkbox", { name: "In-App Notifications" }),
		).not.toBeChecked();
	const quiet = page.waitForRequest(
		(r) =>
			r.url().endsWith("/api/v1/push/settings") &&
			r.postDataJSON()?.previews === false,
	);
	const previews = phone
		? section.locator('[data-setting="notification-previews"]')
		: section.getByRole("switch", {
				name: "Show previews on the lock screen",
			});
	if (!phone) await expect(previews).toBeChecked();
	await tap(previews);
	expect((await quiet).postDataJSON()).toMatchObject({
		endpoint,
		previews: false,
	});
	const commandSwitch = () =>
		section.getByRole(phone ? "checkbox" : "switch", {
			name: "Command approval notifications",
		});
	const tapCommandSwitch = async () => {
		const control = phone
			? section.getByText("Command approval notifications", { exact: true })
			: commandSwitch();
		await control.scrollIntoViewIfNeeded();
		await tap(control);
	};
	const saveCommandApprovals = (value: boolean) =>
		page.waitForResponse(
			(res) =>
				res.url().endsWith("/api/v1/push/settings") &&
				res.request().postDataJSON()?.commandApprovals === value,
		);
	await expect(commandSwitch()).not.toBeChecked();
	const enabled = saveCommandApprovals(true);
	await tapCommandSwitch();
	expect(await (await enabled).json()).toMatchObject({
		commandApprovals: true,
	});
	await expect(commandSwitch()).toBeChecked();
	await page.evaluate(() => localStorage.clear());
	await ready(page);
	section = await openSettings(page, phone);
	if (phone)
		await expect(
			section.locator('[data-setting="agent-activity"]'),
		).toContainText("Notifications with sound");
	else
		await expect(
			section.getByRole("combobox", {
				name: "When an agent finishes or fails",
			}),
		).toHaveValue("both");
	if (phone)
		await expect(
			section.getByRole("checkbox", { name: "Show Previews on Lock Screen" }),
		).not.toBeChecked();
	else
		await expect(
			section.getByRole("switch", {
				name: "Show previews on the lock screen",
			}),
		).not.toBeChecked();
	await expect(commandSwitch()).toBeChecked();
	const disabled = saveCommandApprovals(false);
	await tapCommandSwitch();
	expect(await (await disabled).json()).toMatchObject({
		commandApprovals: false,
	});
	await expect(commandSwitch()).not.toBeChecked();
	const id = await agentId(request, "name=apparish-auth");
	await mockRealtime(request, { action: "turn", id, kind: "finished" });
	await page.waitForTimeout(500);
	await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});

test("notifications without a subscription explain why", async ({
	page,
}, info) => {
	const phone = isPhone();
	await ready(page);
	const section = await openSettings(page, phone);
	if (phone) {
		const row = section.locator('[data-setting="agent-activity"]');
		await expect(row).toContainText("Off");
		await row.tap();
		await page
			.getByTestId("actions")
			.getByRole("button", { name: "Notifications only" })
			.tap();
		await expect(section.getByRole("alert")).toContainText(
			info.project.name === "android"
				? "Sound only still works"
				: "Home Screen",
		);
	} else {
		const select = section.getByRole("combobox", {
			name: "When an agent finishes or fails",
		});
		await expect(select).toHaveValue("off");
		await select.selectOption("sound");
		await expect(select).toHaveValue("sound");
		await select.selectOption("notify");
		await expect(section.getByRole("alert")).toContainText(
			"Sound only still works",
		);
		await expect(select).toHaveValue("sound");
	}
});
