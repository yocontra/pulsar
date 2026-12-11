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

test("search opens saved conversations, titled agents, and jumps to global message hits", async ({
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
	await page.route("**/api/v1/search?*", (r) =>
		r.fulfill({
			json: {
				agents: [
					{ ...agent, conversationTitle: "Nightly release investigation" },
				],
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
			.getByRole("button", { name: /Nightly release investigation/ })
			.click();
	} else {
		await page.locator("button.d-nav-item", { hasText: "Search" }).click();
		const dialog = page.getByRole("dialog", { name: "Search the pool" });
		await dialog
			.getByRole("combobox", { name: "Search" })
			.fill("nightly release");
		await expect(
			dialog.getByRole("option", { name: /Nightly release investigation/ }),
		).toBeVisible();
		await dialog.getByRole("combobox", { name: "Search" }).press("Enter");
	}
	await expect
		.poll(() => decodeURIComponent(new URL(page.url()).hash))
		.toBe(`#/a/${id}`);
	await page.unroute("**/api/v1/search?*");

	await ready(page);
	if (phone) {
		await page.getByLabel("Search agents and messages").fill("fake timers");
		await page
			.getByRole("region", { name: "In messages" })
			.locator(".msr-row")
			.first()
			.click();
	} else {
		await page.locator("button.d-nav-item", { hasText: "Search" }).click();
		const dialog = page.getByRole("dialog", { name: "Search the pool" });
		await dialog.getByLabel("Search").fill("fake timers");
		await dialog
			.getByRole("option")
			.filter({ has: page.locator(".msr-snip") })
			.filter({ has: page.getByText("Agent:", { exact: true }) })
			.first()
			.click();
	}
	const bar = findBar(page);
	await expect(bar.getByRole("searchbox")).toHaveValue("fake timers");
	await expect(
		page.locator("section.session").last().locator("[data-find-current]"),
	).toBeInViewport();
	await bar.getByRole("button", { name: "Close find" }).click();
	await expect(bar).toBeHidden();
});

test("find bar steps matches, handles 0 matches, retries 503, and respects search feature flag", async ({
	page,
	request,
	errors,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	await mockRealtime(request, {
		action: "transcript",
		id,
		text: "Moved the retry test to fake timers too.",
	});
	await openAgent(page, request, "name=apparish-auth", { ready: true });
	await openFind(page);
	const bar = findBar(page);
	await bar.getByRole("searchbox").fill("fake timers");
	await expect(bar.locator(".msr-count")).toHaveText(/^(\d+) of \1$/);
	await bar.getByRole("searchbox").press("Enter");
	await bar.getByRole("button", { name: "Next match" }).click();
	await expect(bar).toContainText(/^2 of /);
	await bar.getByRole("searchbox").fill("zzqqxx");
	await expect(bar).toContainText("No matches");
	await page.evaluate(() => (location.hash = "#/"));
	await expect(bar).toBeHidden();

	await page.evaluate(
		(a) => (location.hash = `#/a/${encodeURIComponent(a)}`),
		id,
	);
	await page.route("**/api/v1/search/messages?**", (r) =>
		r.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "unavailable", message: "down" } }),
		}),
	);
	await openFind(page);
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
	await ready(page);
	await page.evaluate(
		(a) => (location.hash = `#/a/${encodeURIComponent(a)}`),
		id,
	);
	if (findInMore(page)) {
		await moreButton(page).click();
		await expect(
			page
				.getByRole("menu")
				.getByRole("menuitem", { name: "Find in Messages" }),
		).toBeDisabled();
	} else await expect(findButton(page)).toBeDisabled();
});

test("Home's In messages opens the search page on phone", async ({ page }) => {
	test.skip(!isPhone(), "phone only");
	await ready(page);
	await page.getByLabel("Search agents and messages").fill("fake timers");
	const section = page.getByRole("region", { name: "In messages" });
	await section
		.getByRole("button", { name: /^(See all \d+ messages|Open in search)$/ })
		.click();
	await expect(page).toHaveURL(/#\/search\?q=fake(\+|%20)timers$/);
	const box = page.getByLabel("Search conversations and messages");
	await box.fill("fa");
	await expect(
		page.getByText("Type a word of 3 letters or more."),
	).toBeVisible();
});
