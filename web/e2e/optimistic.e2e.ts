import type { Browser } from "@e2e-dev/web";
import type { APIRequest } from "e2e";
import type { AgentsPage } from "../src/api/types.ts";
import {
	agentId,
	allowError,
	expect,
	localhostBase,
	proveInSheet,
	test,
} from "./fixtures.ts";
import {
	allow409,
	apiGet,
	mockPost,
	mockRealtime,
	setupPasskey,
} from "./helpers.ts";

const faults = (r: APIRequest, body: Record<string, unknown> = {}) =>
	mockPost(r, "faults", body);
const held = async (r: APIRequest, name: string) =>
	(
		await apiGet<{ waiting: number }>(
			r,
			`/api/v1/__mock/held?hold=${encodeURIComponent(name)}`,
		)
	).waiting;
const release = (r: APIRequest, name: string) =>
	mockPost(r, "release", { hold: name });

test.afterEach(async ({ request, errors }) => {
	await faults(request);
	allowError(errors, /status of 50[023]|\b50[023]\b/);
});

const bubbles = (b: Browser, text: string) =>
	b.locator(".ds-turn--user, .ds-turn--peer.is-app").filter({ hasText: text });
const echoed = (b: Browser, text: string) =>
	b
		.locator(".ds-turn[data-pulsar-id]:not([data-msg-id^='local:'])")
		.filter({ hasText: text });
async function send(b: Browser, text: string) {
	await b.locator(".composer-input").fill(text);
	await b.keyboard.press("ControlOrMeta+Enter");
}

test("pending send stays out of chat, Retry/dedup, broadcast retry, Answering…, and Stop Stopping…", async ({
	browser,
	screen,
	request,
	app,
	errors,
}) => {
	const local = localhostBase(app.baseUrl);
	const [id, other] = [
		await agentId(request, "name=codex@apparish"),
		await agentId(request, "name=apparish-auth"),
	];
	await browser.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(browser.locator(".transcript-skel")).toHaveCount(0, {
		timeout: 15_000,
	});
	await faults(request, {
		rules: [{ method: "POST", path: "/send", hold: "send" }],
		echoHold: "echo",
	});
	const text = `slow send ${Date.now()}`;
	await send(browser, text);
	await expect(browser.locator(".composer-input")).toHaveValue("");
	await expect.poll(() => held(request, "send")).toBe(1);
	await expect(bubbles(browser, text)).toHaveCount(0);
	await browser.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
		return null;
	}, other);
	await expect(bubbles(browser, text)).toHaveCount(0);
	await browser.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
		return null;
	}, id);
	await expect(browser.locator(".composer-input")).toBeVisible();
	await expect(bubbles(browser, text)).toHaveCount(0);
	await release(request, "send");
	await expect.poll(() => held(request, "echo")).toBe(1);
	await release(request, "echo");
	await expect(echoed(browser, text)).toHaveCount(1);
	await expect(
		browser
			.locator(
				".ds-turn--user .ds-delivery, .ds-turn--peer.is-app .ds-delivery",
			)
			.last(),
	).toHaveText(/^(Sent|Delivered|Read|Replied)/);

	await faults(request, {
		rules: [{ method: "POST", path: "/send", failAfter: 502, count: 1 }],
		echoMs: 1200,
	});
	const lost = `lost response ${Date.now()}`;
	await send(browser, lost);
	const box = screen.getByRole("region", { name: "Device outbox" }).last();
	await expect(box).toContainText(lost);
	await box.getByRole("button", { name: "Retry" }).click();
	await expect(box).toHaveCount(0);
	await expect(echoed(browser, lost)).toHaveCount(1, { timeout: 10_000 });
	await mockRealtime(request, {
		action: "receipt",
		messageId: await echoed(browser, lost).getAttribute("data-pulsar-id"),
		state: "failed",
	});
	await browser.reload();
	await expect(
		echoed(browser, lost).getByRole("button", { name: "Retry" }),
	).toBeVisible();

	const ids: string[] = [];
	await browser.route("**/api/v1/send", async (route) => {
		const input = JSON.parse(route.request.postData ?? "{}");
		if (input.dryRun) return route.continue();
		ids.push(input.clientId);
		if (ids.length === 1)
			return route.continue({
				postData: JSON.stringify({ ...input, resolveToken: "expired" }),
			});
		if (ids.length === 2)
			return route.fulfill({
				status: 503,
				json: {
					error: { code: "unreachable", message: "Temporarily unreachable" },
				},
			});
		return route.continue();
	});
	await browser.goto("/#/broadcast?s=name%3Dapparish-auth");
	await screen.getByLabel("Message to agents").fill("Check revised audience");
	await browser.locator(".bc-send-btn").click();
	await screen
		.getByRole("alertdialog", { name: "Confirm send" })
		.getByRole("button", { name: "Confirm send to 1" })
		.click();
	await browser
		.locator(".bc-error")
		.getByRole("button", { name: "Retry" })
		.click();
	await expect(
		screen.getByRole("link", { name: "View recipients and follow up" }),
	).toBeVisible();
	expect(ids).toHaveLength(3);
	expect(ids[1]).not.toBe(ids[0]);
	expect(ids[2]).toBe(ids[1]);
	allow409(errors);

	const ompId = await agentId(request, "name=omp@apparish");
	await setupPasskey(browser, request, app.baseUrl);
	await mockRealtime(request, {
		action: "interaction",
		id: ompId,
		kind: "confirm",
	});
	await browser.goto(`${local}/#/approval/${encodeURIComponent(ompId)}`);
	const card = browser.locator(".prompt-inline .interaction-card");
	await faults(request, {
		rules: [{ method: "POST", path: "/approvals/", beforeMs: 1200 }],
	});
	await card
		.getByRole("button", { name: /^Yes( · (?:Face ID|Touch ID|passkey))?$/ })
		.click();
	await proveInSheet(screen);
	await expect(card.getByRole("status")).toContainText("Answering…");
	await expect(browser.locator(".prompt-outcome")).toContainText(
		"Confirmed by",
		{ timeout: 10_000 },
	);

	const busy = (
		await apiGet<AgentsPage>(
			request,
			`/api/v1/agents?selector=${encodeURIComponent("status=busy")}&limit=500&sort=name`,
		)
	).items.find((a) => a.canStop && !a.name.startsWith("apparish"))!;
	await browser.goto(`${local}/#/a/${encodeURIComponent(busy.id)}`);
	await faults(request, {
		rules: [{ method: "POST", path: `/agents/${busy.id}/stop`, hold: "stop" }],
	});
	await screen.getByRole("button", { name: "Stop" }).click();
	const cStop = screen.getByRole("alertdialog", { name: "Confirm stop" });
	await cStop.getByRole("button", { name: "Stop this turn" }).click();
	await expect.poll(() => held(request, "stop")).toBe(1);
	await expect(cStop.getByRole("button", { name: "Stopping…" })).toBeDisabled();
	await release(request, "stop");
	await expect(browser.locator(".toast")).toHaveText(
		`Stopped ${busy.name}'s turn`,
	);
});
