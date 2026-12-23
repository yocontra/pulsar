import { expect, test } from "./fixtures.ts";
import { openAgent } from "./helpers.ts";

test("offline refresh keeps the conversation and drains the device outbox in order", async ({
	page,
	request,
	errors,
}) => {
	test.slow();
	const sent: string[] = [];
	let down = false;
	await page.route("**/api/v1/**", async (r) => {
		if (down) return r.abort("internetdisconnected");
		if (r.request().url().endsWith("/send"))
			sent.push(r.request().postDataJSON().body);
		return r.continue();
	});
	await openAgent(page, request, "name=codex@apparish");
	const message = page.locator(".ds-turn .ds-prose").last();
	await expect(message).toBeVisible();
	const text = (await message.textContent())!.slice(0, 24);
	await expect
		.poll(() =>
			page.evaluate(async () => {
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
	const input = page.locator(".composer-input").last();
	const send = async (body: string) => {
		await input.fill(body);
		await page.locator(".composer .send-btn").last().click();
		await expect(input).toHaveValue("");
	};
	const box = page.getByRole("region", { name: "Device outbox" }).last();
	down = true;
	await send("outbox first");
	await expect(box).toContainText("outbox first");
	await page.reload();
	await expect(page.locator(".offline-notice")).toBeVisible({ timeout: 15000 });
	await expect(page.locator(".ds-conv").first()).toContainText(text);
	await expect(box).toContainText("outbox first");
	const header = page
		.locator(".p-agent-header:visible, .d-session-head:visible")
		.last();
	await expect(header).toContainText("Saved copy");
	const saved = header.getByText("Saved copy", { exact: false }).last();
	await expect
		.poll(async () => (await saved.boundingBox())?.y ?? -1)
		.toBeGreaterThanOrEqual(28);
	const summary = box.locator("summary");
	await summary.click();
	await expect(box.locator("ul")).toBeHidden();
	await summary.click();
	await expect(box.locator("ul")).toBeVisible();
	await send("drop this");
	await send("outbox second");
	await box
		.locator("li", { hasText: "drop this" })
		.getByRole("button", { name: "Remove", exact: true })
		.click();
	// The message stays until the confirm. The open dialog hides the page
	// from the accessibility tree, so this looks at the element.
	await expect(page.locator(".q-outbox").last()).toContainText("drop this");
	await page
		.getByRole("button", { name: "Remove message", exact: true })
		.click();
	await expect(box).not.toContainText("drop this");
	expect(sent).toEqual([]);
	down = false;
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(box).toHaveCount(0, { timeout: 15000 });
	await expect(page.locator(".offline-notice")).toHaveCount(0);
	expect(sent).toEqual(["outbox first", "outbox second"]);
	for (let i = errors.length - 1; i >= 0; i--)
		if (
			/ERR_INTERNET_DISCONNECTED|Internet connection appears to be offline|Failed to load resource: (?:The network connection was lost|Load failed)/i.test(
				errors[i]!,
			)
		)
			errors.splice(i, 1);
});

test("a different host cannot receive the pending message and tabs cannot replay it twice", async ({
	page,
	context,
	request,
	errors,
}) => {
	const id = await openAgent(page, request, "name=codex@apparish");
	const input = page.locator(".composer-input").last();
	await expect(input).toBeVisible();
	const url = page.url();
	const second = await context.newPage();
	await second.addInitScript(() =>
		sessionStorage.setItem("pulsar.sendUnproven", "1"),
	);
	await second.goto(url);
	await expect(second.locator(".composer-input").last()).toBeVisible();
	let mismatch = true;
	const received: string[] = [];
	await context.route("**/api/v1/hello", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		if (mismatch) body.machineId = "replacement-host";
		await route.fulfill({ response, json: body });
	});
	await context.route("**/api/v1/send", async (route) => {
		received.push(route.request().postDataJSON().body);
		return route.continue();
	});
	await page.evaluate(() => window.dispatchEvent(new Event("offline")));
	await input.fill("pending across tabs");
	await page.locator(".composer .send-btn").last().click();
	const queue = second.getByRole("region", { name: "Device outbox" }).last();
	await expect(queue).toContainText("pending across tabs");
	const checked = second.waitForResponse("**/api/v1/hello");
	await queue.getByRole("button", { name: "Retry" }).click();
	await checked;
	expect(received).toEqual([]);
	await expect(queue).toContainText("pending across tabs");
	mismatch = false;
	await Promise.all(
		[page, second].map((p) =>
			p.evaluate(() => window.dispatchEvent(new Event("online"))),
		),
	);
	await expect(queue).toHaveCount(0, { timeout: 15000 });
	await expect(page.getByRole("region", { name: "Device outbox" })).toHaveCount(
		0,
	);
	expect(received).toEqual(["pending across tabs"]);
	await second.close();
	expect(errors).toEqual([]);
	expect(id).toBeTruthy();
});
