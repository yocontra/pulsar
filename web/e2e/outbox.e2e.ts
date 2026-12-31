import { allowError, describe, expect, test } from "./fixtures.ts";
import { openAgent } from "./helpers.ts";

describe("device outbox", { tags: ["phone"] }, () => {
	test("offline refresh keeps the conversation and drains the device outbox in order", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		test.slow();
		const sent: string[] = [];
		let down = false;
		await browser.route("**/api/v1/**", async (r) => {
			if (down) return r.abort();
			if (r.request.url.endsWith("/send"))
				sent.push(JSON.parse(r.request.postData ?? "{}").body);
			return r.continue();
		});
		await openAgent(browser, request, "name=codex@apparish");
		const message = browser.locator(".ds-turn .ds-prose").last();
		await expect(message).toBeVisible();
		const text = ((await message.textContent()) ?? "").slice(0, 24);
		await expect
			.poll(() =>
				browser.evaluate<boolean>(async () => {
					const db = await new Promise<IDBDatabase>((resolve) => {
						const r = indexedDB.open("pulsar.reads");
						r.onsuccess = () => resolve(r.result);
					});
					if (!db.objectStoreNames.contains("resources")) return false;
					return new Promise<boolean>((resolve) => {
						const r = db
							.transaction("resources")
							.objectStore("resources")
							.getAllKeys();
						r.onsuccess = () =>
							resolve(r.result.some((k) => String(k).includes("transcript")));
					});
				}),
			)
			.toBe(true);
		const input = browser.locator(".composer-input").last();
		const send = async (body: string) => {
			await input.fill(body);
			await browser.locator(".composer .send-btn").last().click();
			await expect(input).toHaveValue("");
		};
		const box = screen.getByRole("region", { name: "Device outbox" }).last();
		down = true;
		await send("outbox first");
		await expect(box).toContainText("outbox first");
		await browser.reload();
		await expect(browser.locator(".offline-notice")).toBeVisible({
			timeout: 15000,
		});
		await expect(browser.locator(".ds-conv").first()).toContainText(text);
		await expect(box).toContainText("outbox first");
		const header = browser.locator(".p-agent-header, .d-session-head").last();
		await expect(header).toContainText("Saved copy");
		await browser
			.locator('[aria-label="Device outbox"] summary')
			.last()
			.click();
		await expect(
			browser.locator('[aria-label="Device outbox"] ul').last(),
		).toBeHidden();
		await browser
			.locator('[aria-label="Device outbox"] summary')
			.last()
			.click();
		await expect(
			browser.locator('[aria-label="Device outbox"] ul').last(),
		).toBeVisible();
		await send("drop this");
		await send("outbox second");
		await browser
			.locator('[aria-label="Device outbox"] li')
			.filter({ hasText: "drop this" })
			.getByRole("button", { name: "Remove" })
			.click();
		await expect(browser.locator(".q-outbox").last()).toContainText(
			"drop this",
		);
		await screen.getByRole("button", { name: "Remove message" }).click();
		await expect(box).not.toContainText("drop this");
		expect(sent).toEqual([]);
		down = false;
		await browser.evaluate(() => {
			window.dispatchEvent(new Event("online"));
			return null;
		});
		await expect(box).toHaveCount(0, { timeout: 15000 });
		await expect(browser.locator(".offline-notice")).toHaveCount(0);
		expect(sent).toEqual(["outbox first", "outbox second"]);
		allowError(
			errors,
			/ERR_INTERNET_DISCONNECTED|ERR_FAILED|Failed to fetch|Failed to load resource/i,
		);
	});

	test("a different host cannot receive the pending message and tabs cannot replay it twice", async ({
		browser,
		screen,
		request,
	}) => {
		await openAgent(browser, request, "name=codex@apparish");
		const input = browser.locator(".composer-input").last();
		await expect(input).toBeVisible();
		const url = await browser.url();
		const first = browser.tabs()[0]!;
		const second = await browser.newTab();
		await browser.goto(url);
		await expect(browser.locator(".composer-input").last()).toBeVisible();
		let mismatch = true;
		const received: string[] = [];
		await browser.route("**/api/v1/hello", async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as { machineId: string };
			if (mismatch) body.machineId = "replacement-host";
			await route.fulfill({
				status: response.status,
				headers: response.headers,
				json: body,
			});
		});
		await browser.route("**/api/v1/send", async (route) => {
			received.push(JSON.parse(route.request.postData ?? "{}").body);
			return route.continue();
		});
		await first.activate();
		await browser.evaluate(() => {
			window.dispatchEvent(new Event("offline"));
			return null;
		});
		await browser.locator(".composer-input").last().fill("pending across tabs");
		await browser.locator(".composer .send-btn").last().click();
		await second.activate();
		const queue = screen.getByRole("region", { name: "Device outbox" }).last();
		await expect(queue).toContainText("pending across tabs");
		const checked = browser.waitForResponse("**/api/v1/hello");
		await queue.getByRole("button", { name: "Retry" }).click();
		await checked;
		expect(received).toEqual([]);
		await expect(queue).toContainText("pending across tabs");
		mismatch = false;
		await browser.evaluate(() => {
			window.dispatchEvent(new Event("online"));
			return null;
		});
		await first.activate();
		await browser.evaluate(() => {
			window.dispatchEvent(new Event("online"));
			return null;
		});
		await expect(
			screen.getByRole("region", { name: "Device outbox" }),
		).toHaveCount(0, { timeout: 15000 });
		await second.close();
		expect(received).toEqual(["pending across tabs"]);
	});
});
