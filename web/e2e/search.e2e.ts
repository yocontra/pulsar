import type { Browser } from "@e2e-dev/web";
import type { Screen } from "e2e";
import { agentId, allowError, expect, ready, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	mockRealtime,
	openAgent,
	settled,
} from "./helpers.ts";

const findBar = (browser: Browser) =>
	browser.locator('[role="search"][aria-label="Find in messages"]');
async function openFind(browser: Browser, screen: Screen) {
	const wide = await browser.evaluate<boolean>(() => window.innerWidth > 400);
	if (wide)
		return screen.getByRole("button", { name: "Find in messages" }).click();
	await screen
		.getByTestId("agent-actions")
		.last()
		.getByRole("button", { name: "More" })
		.click();
	await screen
		.getByRole("menu")
		.getByRole("menuitem", { name: "Find in messages" })
		.click();
}
async function runPoolQuery(browser: Browser, screen: Screen, query: string) {
	await ready(browser);
	if (await isPhone(browser)) {
		const field = screen.getByLabel("Search agents and messages");
		if (!(await field.isVisible()))
			await screen.getByRole("button", { name: "Search agents" }).tap();
		await field.fill(query);
		return screen;
	}
	await browser
		.locator("button.d-nav-item")
		.filter({ hasText: "Search" })
		.click();
	const dialog = screen.getByRole("dialog", { name: "Search" });
	await dialog.getByLabel("Search").fill(query);
	return dialog;
}

test("search opens saved conversations, titled agents, and jumps to global message hits", async ({
	browser,
	screen,
	request,
}) => {
	const [id, remote, project] = [
		await agentId(request, "name=apparish-auth"),
		await agentId(request, "machine=mbp-a"),
		"saved-search-fixture",
	];
	await browser.route("**/api/v1/sessions/saved?*", (route) => {
		const params = new URL(route.request.url).searchParams;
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
	const scope1 = await runPoolQuery(browser, screen, project);
	const phone = await isPhone(browser);
	await expect(scope1.getByText("Saved auth investigation")).toBeVisible();
	await scope1.getByText("Remote notebook").first().click();
	await expect
		.poll(async () => decodeURIComponent(new URL(await browser.url()).hash))
		.toBe(`#/a/${remote}`);
	await expect(browser.locator(".ds-conv, .session").last()).toBeVisible();
	await settled(browser);

	const agent = await apiGet<Record<string, unknown>>(
		request,
		`/api/v1/agents/${encodeURIComponent(id)}`,
	);
	await browser.route("**/api/v1/search?*", (r) =>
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
	const scope2 = await runPoolQuery(browser, screen, "nightly release");
	if (phone)
		await scope2
			.getByRole("region", { name: "Agents and conversations" })
			.getByRole("button", { name: /Nightly release investigation/ })
			.click();
	else {
		await expect(
			scope2.getByRole("option", { name: /Nightly release investigation/ }),
		).toBeVisible();
		await scope2.getByRole("combobox", { name: "Search" }).press("Enter");
	}
	await expect
		.poll(async () => decodeURIComponent(new URL(await browser.url()).hash))
		.toBe(`#/a/${id}`);
	await expect(browser.locator(".ds-conv, .session").last()).toBeVisible();
	await settled(browser);
	await browser.unroute("**/api/v1/search?*");

	const scope3 = await runPoolQuery(browser, screen, "fake timers");
	if (phone)
		await browser
			.locator('[aria-label="In messages"] .msr-row')
			.first()
			.click();
	else
		await scope3
			.getByRole("option")
			.filter({ hasText: "Agent:" })
			.first()
			.click();
	const bar = findBar(browser);
	await expect(bar.getByRole("searchbox")).toHaveValue("fake timers");
	await expect(
		browser.locator("section.session [data-find-current]").last(),
	).toBeInViewport();
	await bar.getByRole("button", { name: "Close find" }).click();
	await expect(bar).toBeHidden();
});

test("find bar steps matches and retries 503", async ({
	browser,
	screen,
	request,
	errors,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	await mockRealtime(request, {
		action: "transcript",
		id,
		text: "Moved the retry test to fake timers too.",
	});
	await openAgent(browser, request, "name=apparish-auth", { ready: true });
	await openFind(browser, screen);
	const bar = findBar(browser);
	await bar.getByRole("searchbox").fill("fake timers");
	await expect(browser.locator(".msr-count")).toHaveText(/^(\d+) of \1$/);
	await bar.getByRole("button", { name: "Next match" }).click();
	await expect(browser.locator(".msr-count")).toHaveText(/^1 of \d+$/);
	await bar.getByRole("searchbox").fill("zzqqxx");
	await expect(bar).toContainText("No matches");

	await browser.route("**/api/v1/search/messages?**", (r) =>
		r.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "unavailable", message: "down" } }),
		}),
	);
	await browser.reload();
	await openFind(browser, screen);
	await bar.getByRole("searchbox").fill("fake timers");
	await expect(bar).toContainText("Couldn't search");
	await browser.unroute("**/api/v1/search/messages?**");
	await bar.getByRole("button", { name: "Retry" }).click();
	await expect(bar).toContainText(/\d+ of \d+/);
	allowError(errors, /status of 503|\b503\b/);
});
