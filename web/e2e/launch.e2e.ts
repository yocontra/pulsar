import type { Screen } from "e2e";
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

const draft = (screen: Screen) => screen.getByTestId("launch-draft");
async function usePath(screen: Screen, path: string) {
	await screen.getByTestId("launch-project").click();
	await screen.getByRole("button", { name: "Add path…" }).click();
	await screen
		.getByRole("searchbox", { name: "Search projects..." })
		.fill(path);
	await screen.getByRole("button", { name: `Use ${path}` }).click();
}

async function useModel(
	browser: import("@e2e-dev/web").Browser,
	screen: Screen,
	model: string,
) {
	await screen.getByTestId("launch-model").click();
	await screen
		.getByRole("searchbox", { name: "Search or type a model…" })
		.fill(model);
	await screen.getByRole("button", { name: `Use ${model}` }).click();
	if (await isPhone(browser))
		await expect(browser.locator("ion-modal.show-modal")).toHaveCount(0);
}

test("start agent locally, handle trust/fail states, and validate machine settings", async ({
	browser,
	screen,
	request,
	app,
}) => {
	await ready(browser);
	if (await isPhone(browser)) {
		await screen.getByRole("button", { name: "New agent" }).click();
		const box = draft(screen).getByRole("textbox", { name: "First message" });
		await box.fill("hello from the phone");
		await screen.getByRole("button", { name: "Start agent" }).click();
		await screen
			.getByRole("dialog", { name: "Confirm it's you" })
			.getByRole("button", { name: /close|cancel/i })
			.first()
			.click();
		await expect(box).toHaveValue("hello from the phone");
		return;
	}
	await setupPasskey(browser, request, app.baseUrl);
	await screen
		.getByRole("complementary", { name: "Pool" })
		.getByRole("button", { name: "New agent" })
		.click();
	await screen.getByTestId("launch-harness").click();
	await expect(
		screen.getByRole("option", { name: /OMP.*Not found on studio/ }),
	).toBeVisible();
	await screen.getByRole("option", { name: /Codex/ }).click();
	await screen.getByTestId("launch-workspace").click();
	await screen.getByRole("option", { name: "New worktree" }).click();
	await usePath(screen, "~/plain-folder");
	await expect(screen.getByTestId("launch-why")).toHaveText(
		"Use Current checkout for folders outside Git.",
	);
	await screen.getByTestId("launch-workspace").click();
	await screen.getByRole("option", { name: "Current checkout" }).click();
	await draft(screen)
		.getByRole("textbox", { name: "First message" })
		.fill("fix the login bug");
	await screen.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(screen);
	await expect(browser).toHaveURL(/#\/a\/codex%3A/, { timeout: 15_000 });

	await browser.keyboard.press("ControlOrMeta+Alt+KeyN");
	await usePath(screen, "~/Projects/trust-me");
	await expect(
		screen.getByRole("button", { name: "Start agent" }),
	).toBeDisabled();
	await expect(screen.getByTestId("launch-why")).toHaveText(
		"Write a first message to start.",
	);
	await draft(screen)
		.getByRole("textbox", { name: "First message" })
		.fill("trust this folder");
	await screen.getByRole("button", { name: "Start agent" }).click();
	await expect(
		browser
			.locator('[data-testid="launch-draft"] .ds-status-text')
			.filter({ hasText: "Waiting in the terminal" }),
	).toBeVisible({ timeout: 10_000 });
	await mockPost(request, "launch/answer");
	await expect(browser).toHaveURL(/#\/a\//, { timeout: 15_000 });
});

test("first-turn settings match launch machine and refusal keeps message", async ({
	browser,
	screen,
	request,
	app,
}) => {
	await resetPasskeys(request);
	await softAuthenticator(browser);
	await browser.goto(`${localhostBase(app.baseUrl)}/#/new?machine=desk`);
	await registerPasskey(browser);
	const d = draft(screen);
	await d.getByTestId("launch-harness").click();
	await screen.getByRole("option", { name: /Codex/ }).click();
	await useModel(browser, screen, "studio-model");
	await d
		.getByRole("textbox", { name: "First message" })
		.fill("launch settings ready");
	await d.getByRole("button", { name: "Start agent" }).click();
	await expect(d.getByRole("alert")).toContainText("your message was not sent");
	await useModel(browser, screen, "desk-model");
	await d.getByRole("button", { name: "Start agent" }).click();
	await expect(browser).toHaveURL(/#\/a\//, { timeout: 15_000 });
});

test("Auto picks the least busy machine and can start an agent", async ({
	browser,
	screen,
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
	await browser.route("**/api/v1/facets?*", (route) => {
		const q = new URL(route.request.url).searchParams;
		if (q.get("facet") !== "machine") return route.fallback();
		return route.fulfill({
			json: q.get("selector")?.includes("busy")
				? count({ [idle]: 1, [quiet]: 1 })
				: count({ [idle]: 2, [quiet]: 3 }),
		});
	});
	await browser.goto("/#/new?machine=studio");
	await screen.getByTestId("launch-machine").click();
	await screen.getByRole("option", { name: /Auto \(least loaded\)/ }).click();
	await expect(screen.getByTestId("launch-machine")).toContainText(idle);
	if (await isPhone(browser))
		await expect(browser.locator("ion-modal.show-modal")).toHaveCount(0);
	await draft(screen)
		.getByRole("textbox", { name: "First message" })
		.fill("hello");
	await expect(
		screen.getByRole("button", { name: "Start agent" }),
	).toBeEnabled();
});

test("a failed start keeps the first message after a reload", async ({
	browser,
	screen,
	request,
	app,
}) => {
	await setupPasskey(browser, request, app.baseUrl);
	await browser.evaluate(() => {
		location.hash = "#/new";
		return null;
	});
	await usePath(screen, "~/Projects/will-fail");
	const box = draft(screen).getByRole("textbox", { name: "First message" });
	await box.fill("a long first message");
	await screen.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(screen);
	await expect(draft(screen).getByRole("alert")).toContainText(
		"command not found",
	);
	await browser.reload();
	await expect(box).toHaveValue("a long first message");
});

test("an issue keeps the message that is already there", async ({
	browser,
	screen,
}) => {
	await browser.goto("/#/new");
	const box = draft(screen).getByRole("textbox", { name: "First message" });
	const pick = async (n: number) => {
		await screen.getByRole("button", { name: "From issue…" }).click();
		await browser
			.locator('[aria-label="Start from issue"] li button')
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

test("New agent leaves the sensitive screen", async ({
	browser,
	screen,
	request,
}) => {
	await browser.route("**/sensitive", (route) => route.fulfill({ json: [] }));
	await withMockSession(browser, request);
	await browser.evaluate(() => {
		location.hash = "#/new?sensitive=1";
		return null;
	});
	await expect(screen.getByTestId("launch-sensitive")).toBeVisible();
	await screen
		.getByRole("complementary", { name: "Pool" })
		.getByRole("button", { name: "New agent" })
		.click();
	await expect(browser).toHaveURL(/#\/new$/);
	await expect(screen.getByTestId("launch-sensitive")).toHaveCount(0);
});

test("the project picker follows the arrow keys and ignores an IME Enter", async ({
	browser,
	screen,
}) => {
	await browser.route("**/machines/*/projects", async (route) => {
		const response = await route.fetch();
		const json = (await response.json()) as Record<string, unknown>;
		json.projects = Array.from({ length: 40 }, (_, i) => ({
			path: `/work/project-${i}`,
			name: `project-${i}`,
			agents: 0,
			lastSeen: 1,
		}));
		return route.fulfill({
			status: response.status,
			headers: response.headers,
			json: json as never,
		});
	});
	await browser.goto("/#/new");
	const button = screen.getByTestId("launch-project");
	await expect(button).toContainText("project-0");
	await button.click();
	const search = screen.getByRole("searchbox", { name: "Search projects..." });
	for (let i = 0; i < 25; i++) await search.press("ArrowDown");
	await expect(
		screen.getByRole("option", { name: /^project-25\b/ }),
	).toBeInViewport({ ratio: 0.9 });
	await browser.evaluate(() => {
		const el = document.querySelector('[aria-label="Search projects..."]');
		el?.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Enter",
				isComposing: true,
				bubbles: true,
			}),
		);
		return null;
	});
	await expect(search).toBeVisible();
	await search.press("Enter");
	await expect(button).toContainText("project-25");
});
