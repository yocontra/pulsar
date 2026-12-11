import type { Page } from "@playwright/test";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { apiGet, isPhone, mockRealtime, openAgent } from "./helpers.ts";

const findInMore = (page: Page) => (page.viewportSize()?.width ?? 1440) <= 400;
const findButton = (page: Page) =>
	page.getByRole("button", { name: "Find in messages", exact: true });
const moreButton = (page: Page) =>
	page
		.getByTestId("agent-actions")
		.last()
		.getByRole("button", { name: "More" });

async function openFind(page: Page) {
	if (!findInMore(page)) return findButton(page).click();
	await moreButton(page).click();
	await page
		.getByRole("menu")
		.getByRole("menuitem", { name: "Find in Messages" })
		.click();
}

const findBar = (page: Page) =>
	page.getByRole("search", { name: "Find in messages" });

test("search opens saved conversations by project and live conversations by title", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const id = await agentId(request, "name=apparish-auth");
	const remote = await agentId(request, "machine=mbp-a");
	const project = "saved-search-fixture";
	await page.route("**/api/v1/sessions/saved?*", (route) => {
		const params = new URL(route.request().url()).searchParams;
		if (params.get("q") !== project)
			return route.fulfill({ json: { items: [] } });
		const peer = params.get("scope") === "peers";
		return route.fulfill({
			json: {
				items: [
					{
						id: peer ? remote : id,
						name: peer ? "Remote notebook" : "Saved auth investigation",
						project,
						harness: "claude",
						lastSeen: Date.now(),
						...(peer ? { machine: "mbp-a" } : {}),
					},
				],
			},
		});
	});
	await ready(page);
	if (phone) {
		await page.getByLabel("Search agents and messages").fill(project);
		await expect(
			page.getByText("Saved auth investigation", { exact: true }),
		).toBeVisible();
		await page.getByRole("button", { name: /Remote notebook/ }).tap();
	} else {
		await page.locator("button.d-nav-item", { hasText: "Search" }).click();
		const dialog = page.getByRole("dialog", { name: "Search the pool" });
		await dialog.getByLabel("Search").fill(project);
		await expect(
			dialog
				.getByRole("option")
				.filter({ hasText: "Saved auth investigation" }),
		).toBeVisible();
		await dialog
			.getByRole("option")
			.filter({ hasText: "Remote notebook" })
			.click();
	}
	await expect
		.poll(() => decodeURIComponent(new URL(page.url()).hash))
		.toBe(`#/a/${remote}`);

	const agent = await apiGet<Record<string, unknown>>(
		request,
		`/api/v1/agents/${encodeURIComponent(id)}`,
	);
	const title = "Nightly release investigation";
	await page.route("**/api/v1/search?*", (route) =>
		route.fulfill({
			json: {
				agents: [{ ...agent, conversationTitle: title }],
				machines: [],
				projects: [],
				tags: [],
			},
		}),
	);
	await ready(page);
	if (phone) {
		await page.getByLabel("Search agents and messages").fill("nightly release");
		await page
			.getByRole("region", { name: "Agents and conversations" })
			.getByRole("button", { name: new RegExp(title) })
			.click();
	} else {
		await page.locator("button.d-nav-item", { hasText: "Search" }).click();
		const dialog = page.getByRole("dialog", { name: "Search the pool" });
		await dialog
			.getByRole("combobox", { name: "Search" })
			.fill("nightly release");
		await expect(
			dialog.getByRole("option", { name: new RegExp(title) }),
		).toBeVisible();
		await dialog.getByRole("combobox", { name: "Search" }).press("Enter");
	}
	await expect
		.poll(() => decodeURIComponent(new URL(page.url()).hash))
		.toBe(`#/a/${id}`);
});

test("message hit opens session with find bar, and global result jumps outside scope", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await ready(page);
	if (phone) {
		const box = page.getByLabel("Search agents and messages");
		await box.fill("fake timers");
		const list = page.getByRole("region", { name: "In messages" });
		const first = list.locator(".msr-row").first();
		await expect(first.locator(".msr-who")).toHaveText("Agent:");
		await expect(first.locator("mark").first()).toHaveText(/fake|timers/i);
		await first.click();
	} else {
		await page.locator("button.d-nav-item", { hasText: "Search" }).click();
		const dialog = page.getByRole("dialog", { name: "Search the pool" });
		await dialog.getByLabel("Search").fill("fake timers");
		const hit = dialog
			.getByRole("option")
			.filter({ has: page.locator(".msr-snip") })
			.filter({ has: page.getByText("Agent:", { exact: true }) })
			.first();
		await expect(hit.locator(".msr-who")).toHaveText("Agent:");
		await expect(hit.locator("mark")).toHaveText(["fake", "timers"]);
		await hit.click();
	}
	const bar = findBar(page);
	await expect(bar.getByRole("searchbox")).toHaveValue("fake timers");
	const current = page
		.locator("section.session")
		.last()
		.locator("[data-find-current]");
	await expect(current).toBeInViewport();
	await bar.getByRole("button", { name: "Close find" }).click();
	await expect(bar).toBeHidden();

	const id = await agentId(request, "name=apparish-auth");
	const { hits } = await apiGet<{
		hits: { eventId: string; cursor: string | null }[];
	}>(
		request,
		`/api/v1/search/messages?q=fake+timers&agent=${encodeURIComponent(id)}`,
	);
	const [chosen, ...other] = hits;
	await page.route("**/search/messages?**", (route) => {
		const local = new URL(route.request().url()).searchParams.has("agent");
		return route.fulfill({
			json: { q: "fake timers", agents: [], hits: local ? other : [chosen] },
		});
	});
	await ready(page);
	if (phone) {
		await page.getByLabel("Search agents and messages").fill("fake timers");
		await page
			.getByRole("region", { name: "In messages" })
			.locator(".msr-row")
			.click();
	} else {
		await page.locator("button.d-nav-item", { hasText: "Search" }).click();
		const dialog = page.getByRole("dialog", { name: "Search the pool" });
		await dialog.getByLabel("Search").fill("fake timers");
		await dialog
			.getByRole("option")
			.filter({ has: page.locator(".msr-snip") })
			.click();
	}
	await expect(
		page.locator(`[data-ev-id="${chosen!.eventId}"][data-find-current]`),
	).toBeInViewport({ timeout: 10_000 });
});

test("find bar steps through older matches, handles 0 matches, and closes on leave", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	const body = await apiGet<{
		hits: { eventId: string; cursor: string | null }[];
	}>(
		request,
		`/api/v1/search/messages?q=${encodeURIComponent("fake timers")}&agent=${encodeURIComponent(id)}`,
	);
	const oldest = body.hits[0]!;
	await mockRealtime(request, {
		action: "transcript",
		id,
		text: "Moved the retry test to fake timers too.",
	});
	await ready(page);
	await page.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
	}, id);
	await openFind(page);
	const bar = findBar(page);
	await bar.getByRole("searchbox").fill("fake timers");
	const count = bar.locator(".msr-count");
	await expect(count).toHaveText(/^(\d+) of \1$/);
	const n = Number((await count.textContent())!.split(" ")[0]);
	expect(n).toBeGreaterThan(body.hits.length);
	await bar.getByRole("searchbox").press("Enter");
	await expect(bar).toContainText(`1 of ${n}`);
	await expect(
		page
			.locator("section.session")
			.last()
			.locator(`[data-ev-id="${oldest.eventId}"]`),
	).toHaveAttribute("data-find-current", "");
	await bar.getByRole("button", { name: "Next match" }).click();
	await expect(bar).toContainText(`2 of ${n}`);
	await bar.getByRole("button", { name: "Previous match" }).click();
	await expect(bar).toContainText(`1 of ${n}`);
	await bar.getByRole("searchbox").fill("zzqqxx");
	await expect(bar).toContainText("No matches");
	await expect(bar.getByRole("button", { name: "Next match" })).toBeDisabled();
	await page.evaluate(() => {
		location.hash = "#/";
	});
	await expect(bar).toBeHidden();
});

test("Home's In messages opens the search page on phone", async ({ page }) => {
	test.skip(!isPhone(), "phone only");
	await ready(page);
	await page.getByLabel("Search agents and messages").fill("fake timers");
	const section = page.getByRole("region", { name: "In messages" });
	await expect(section.locator(".msr-row").first()).toBeVisible();
	await section
		.getByRole("button", { name: /^(See all \d+ messages|Open in search)$/ })
		.click();
	await expect(page).toHaveURL(/#\/search\?q=fake(\+|%20)timers$/);
	const box = page.getByLabel("Search conversations and messages");
	await expect(box).toHaveValue("fake timers");
	await box.fill("fa");
	await expect(
		page.getByText("Type a word of 3 letters or more."),
	).toBeVisible();
});

test("search failure retries and search disabled states disable entry points", async ({
	page,
	request,
	errors,
}) => {
	await openAgent(page, request, "name=apparish-auth", { ready: true });
	await page.route("**/api/v1/search/messages?**", (r) =>
		r.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "unavailable", message: "down" } }),
		}),
	);
	await openFind(page);
	const bar = findBar(page);
	await bar.getByRole("searchbox").fill("fake timers");
	await expect(bar).toContainText("Couldn't search");
	await page.unroute("**/api/v1/search/messages?**");
	await bar.getByRole("button", { name: "Retry" }).click();
	await expect(bar).toContainText(/\d+ of \d+/);
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 503/.test(e)),
	);

	await page.route("**/api/v1/hello**", async (r) => {
		const res = await r.fetch();
		const body = (await res.json()) as { features: string[] };
		body.features = body.features.filter((f) => f !== "search");
		await r.fulfill({ response: res, json: body });
	});
	const id = await agentId(request, "name=apparish-auth");
	await ready(page);
	await page.evaluate((a) => {
		location.hash = `#/a/${encodeURIComponent(a)}`;
	}, id);
	if (findInMore(page)) {
		await moreButton(page).click();
		await expect(
			page
				.getByRole("menu")
				.getByRole("menuitem", { name: "Find in Messages" }),
		).toBeDisabled();
	} else {
		await expect(findButton(page)).toBeDisabled();
	}
});
