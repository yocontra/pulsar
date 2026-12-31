import type { Page } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	ready,
	registerPasskey,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	mockPost,
	setupPasskey,
	withMockSession,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

const draft = (page: Page) => page.getByTestId("launch-draft");
async function usePath(page: Page, path: string) {
	await page.getByTestId("launch-project").click();
	await page.getByRole("button", { name: "Add path…" }).click();
	await page.getByRole("searchbox", { name: "Search projects..." }).fill(path);
	await page.getByRole("button", { name: `Use ${path}` }).click();
}

async function useModel(page: Page, model: string) {
	await page.getByTestId("launch-model").click();
	await page
		.getByRole("searchbox", { name: "Search or type a model…" })
		.fill(model);
	await page.getByRole("button", { name: `Use ${model}` }).click();
	// The phone picker is a sheet: it holds the focus until it has closed.
	if (isPhone())
		await expect(page.locator("ion-modal.show-modal")).toHaveCount(0);
}

test("start agent locally, handle trust/fail states, and validate machine settings", async ({
	page,
	request,
	context,
}) => {
	if (isPhone()) {
		await ready(page);
		await page.getByRole("button", { name: "New agent" }).click();
		const box = draft(page).getByRole("textbox", { name: "First message" });
		await box.fill("hello from the phone");
		await page.getByRole("button", { name: "Start agent" }).click();
		await page
			.getByRole("dialog", { name: "Confirm it's you" })
			.getByRole("button", { name: /close|cancel/i })
			.first()
			.click();
		await expect(box).toHaveValue("hello from the phone");
	} else {
		await setupPasskey(page, request, context);
		// Home has its own "New agent" button; this is the one in the sidebar.
		await page
			.getByRole("complementary", { name: "Pool" })
			.getByRole("button", { name: "New agent" })
			.click();
		await page.getByTestId("launch-harness").click();
		await expect(
			page.getByRole("option", { name: /OMP.*Not found on studio/ }),
		).toBeVisible();
		await page.getByRole("option", { name: /Codex/ }).click();
		await page.getByTestId("launch-workspace").click();
		await page.getByRole("option", { name: "New worktree" }).click();
		await usePath(page, "~/plain-folder");
		await expect(page.getByTestId("launch-why")).toHaveText(
			"Use Current checkout for folders outside Git.",
		);
		await page.getByTestId("launch-workspace").click();
		await page.getByRole("option", { name: "Current checkout" }).click();
		await draft(page)
			.getByRole("textbox", { name: "First message" })
			.fill("fix the login bug");
		await page.getByRole("button", { name: "Start agent" }).click();
		await proveInSheet(page);
		await expect(page).toHaveURL(/#\/a\/codex%3A/, { timeout: 15_000 });

		await page.keyboard.press("ControlOrMeta+Alt+KeyN");
		await usePath(page, "~/Projects/trust-me");
		// An empty first message cannot start an agent.
		await expect(
			page.getByRole("button", { name: "Start agent" }),
		).toBeDisabled();
		await expect(page.getByTestId("launch-why")).toHaveText(
			"Write a first message to start.",
		);
		await draft(page)
			.getByRole("textbox", { name: "First message" })
			.fill("trust this folder");
		await page.getByRole("button", { name: "Start agent" }).click();
		await expect(
			draft(page).locator(".ds-status-text", {
				hasText: "Waiting in the terminal",
			}),
		).toBeVisible({ timeout: 10_000 });
		await mockPost(request, "launch/answer");
		await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
	}
});

test("first-turn settings match launch machine and refusal keeps message", async ({
	page,
	request,
}) => {
	await resetPasskeys(request);
	await softAuthenticator(page);
	await page.goto(`${localhostBase()}/#/new?machine=desk`);
	await registerPasskey(page);
	const d = draft(page);
	await d.getByTestId("launch-harness").click();
	await page.getByRole("option", { name: /Codex/ }).click();
	await useModel(page, "studio-model");
	await d
		.getByRole("textbox", { name: "First message" })
		.fill("launch settings ready");
	await d.getByRole("button", { name: "Start agent" }).click();
	await expect(d.getByRole("alert")).toContainText("your message was not sent");
	await useModel(page, "desk-model");
	await d.getByRole("button", { name: "Start agent" }).click();
	await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
});

test("Auto picks the least busy machine and can start an agent", async ({
	page,
	request,
}) => {
	const { workers } = await apiGet<{ workers: string[] }>(
		request,
		"/api/v1/hello",
	);
	const [idle, quiet] = [workers.at(-1)!, workers.at(-2)!];
	const count = (own: Record<string, number>) => ({
		facet: "machine",
		values: workers.map((value) => ({ value, count: own[value] ?? 9 })),
	});
	await page.route("**/api/v1/facets?*", (route) => {
		const q = new URL(route.request().url()).searchParams;
		if (q.get("facet") !== "machine") return route.fallback();
		return route.fulfill({
			json: q.get("selector")?.includes("busy")
				? count({ [idle]: 1, [quiet]: 1 })
				: count({ [idle]: 2, [quiet]: 3 }),
		});
	});
	await page.goto("/#/new?machine=studio");
	await page.getByTestId("launch-machine").click();
	await page.getByRole("option", { name: /Auto \(least loaded\)/ }).click();
	await expect(page.getByTestId("launch-machine")).toContainText(idle);
	// The phone picker is a sheet: it holds the focus until it has closed.
	if (isPhone())
		await expect(page.locator("ion-modal.show-modal")).toHaveCount(0);
	await draft(page)
		.getByRole("textbox", { name: "First message" })
		.fill("hello");
	await expect(page.getByRole("button", { name: "Start agent" })).toBeEnabled();
});

test("a failed start keeps the first message after a reload", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "The draft storage is the same on the phone.");
	await setupPasskey(page, request, context);
	await page.evaluate(() => (location.hash = "#/new"));
	await usePath(page, "~/Projects/will-fail");
	const box = draft(page).getByRole("textbox", { name: "First message" });
	await box.fill("a long first message");
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(draft(page).getByRole("alert")).toContainText(
		"command not found",
	);
	await page.reload();
	await expect(box).toHaveValue("a long first message");
});

test("an issue keeps the message that is already there", async ({ page }) => {
	await page.goto("/#/new");
	const box = draft(page).getByRole("textbox", { name: "First message" });
	const pick = async (n: number) => {
		await page.getByRole("button", { name: "From issue…" }).click();
		await page
			.getByRole("region", { name: "Start from issue" })
			.locator("li button")
			.nth(n)
			.click();
	};
	await pick(0);
	await expect(box).toHaveValue(/^Work on /);
	const first = await box.inputValue();
	await pick(1);
	await expect(box).not.toHaveValue(first);
	expect(await box.inputValue()).not.toContain(first);
	await box.fill("Only touch the parser.");
	await pick(0);
	await expect(box).toHaveValue(`${first}\n\nOnly touch the parser.`);
});

test("New agent leaves the sensitive screen", async ({ page, request }) => {
	test.skip(isPhone(), "The phone page already resets.");
	await page.route("**/sensitive", (route) => route.fulfill({ json: [] }));
	await withMockSession(page, request);
	await page.evaluate(() => {
		location.hash = "#/new?sensitive=1";
	});
	await expect(page.getByTestId("launch-sensitive")).toBeVisible();
	await page
		.getByRole("complementary", { name: "Pool" })
		.getByRole("button", { name: "New agent" })
		.click();
	await expect(page).toHaveURL(/#\/new$/);
	await expect(page.getByTestId("launch-sensitive")).toHaveCount(0);
});

test("the project picker follows the arrow keys and ignores an IME Enter", async ({
	page,
}) => {
	test.skip(isPhone(), "The phone picker has no arrow keys.");
	await page.route("**/machines/*/projects", async (route) => {
		const response = await route.fetch();
		const json = await response.json();
		json.projects = Array.from({ length: 40 }, (_, i) => ({
			path: `/work/project-${i}`,
			name: `project-${i}`,
			agents: 0,
			lastSeen: 1,
		}));
		return route.fulfill({ response, json });
	});
	await page.goto("/#/new");
	const button = page.getByTestId("launch-project");
	await expect(button).toContainText("project-0");
	await button.click();
	const search = page.getByRole("searchbox", { name: "Search projects..." });
	for (let i = 0; i < 25; i++) await search.press("ArrowDown");
	await expect(page.getByRole("option", { name: "project-25" })).toBeInViewport(
		{ ratio: 0.9 },
	);
	await search.dispatchEvent("keydown", {
		key: "Enter",
		isComposing: true,
		bubbles: true,
	});
	await expect(search).toBeVisible();
	await search.press("Enter");
	await expect(button).toContainText("project-25");
});
