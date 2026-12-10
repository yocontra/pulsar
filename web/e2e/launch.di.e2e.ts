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
import { isPhone, mockPost, setupPasskey } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

/**
 * New agent (features/launch) on desktop and phone: the draft, its pickers,
 * Send's reasons, the start steps, the folder-trust wait, a failure,
 * another machine, and first-turn settings.
 */

async function open(page: Page, hash = "") {
	await page.goto(`${localhostBase()}/${hash}`);
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
}

const draft = (page: Page) => page.getByTestId("launch-draft");

async function usePath(page: Page, path: string) {
	await page.getByTestId("launch-project").click();
	await page.getByRole("button", { name: "Add path…" }).click();
	await page.getByRole("searchbox", { name: "Search projects..." }).fill(path);
	await page.getByRole("button", { name: `Use ${path}` }).click();
}

test("start an agent here: draft, Prove Human, steps, then its session", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	await setupPasskey(page, request, context);
	await page.getByRole("button", { name: "New agent" }).click();
	await expect(page).toHaveURL(/#\/new$/);
	const d = draft(page);
	await expect(d.getByRole("heading", { level: 1 })).toContainText(
		/Start an agent in.+on\s*studio/,
	);
	await expect(page.getByTestId("launch-project")).toHaveAccessibleName(
		/^Project: /,
	);
	await page.getByTestId("launch-harness").click();
	await expect(
		page.getByRole("option", { name: /omp.*Not found on studio/ }),
	).toBeVisible();
	await page.getByRole("option", { name: /Codex/ }).click();
	await expect(page.getByTestId("launch-harness")).toHaveAccessibleName(
		"Harness: Codex",
	);

	await page.getByTestId("launch-workspace").click();
	await page.getByRole("option", { name: "New worktree" }).click();
	await expect(page.getByTestId("launch-base")).toHaveAccessibleName(
		"Base branch: main",
	);
	await page.getByTestId("launch-base").click();
	await page
		.getByRole("searchbox", { name: "Search branches..." })
		.fill("release");
	await page.getByRole("option", { name: "release/2.0" }).click();

	await usePath(page, "~/plain-folder");
	await expect(page.getByTestId("launch-why")).toHaveText(
		"That folder isn't a git repo. Use Current checkout.",
	);
	await expect(
		page.getByRole("button", { name: "Start agent" }),
	).toBeDisabled();
	await page.getByTestId("launch-workspace").click();
	await page.getByRole("option", { name: "Current checkout" }).click();
	await expect(page.getByTestId("launch-why")).toHaveCount(0);

	await d
		.getByRole("textbox", { name: "First message" })
		.fill("fix the login bug");
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(d.getByRole("status")).toContainText(
		/Starting Codex…|Waiting for Codex…/,
	);
	await expect(d.locator(".ld-shimmer")).toBeVisible();
	await expect(page).toHaveURL(/#\/a\/codex%3A/, { timeout: 15_000 });
	await expect(page.locator(".d-session-head")).toContainText(
		"codex@plain-folder",
	);
});

test("the phone's draft: chips, picker pages, and Prove Human to start", async ({
	page,
}) => {
	test.skip(!isPhone(), "phone only");
	await ready(page);
	await page.getByRole("button", { name: "New agent" }).click();
	await expect(page).toHaveURL(/#\/new$/);
	const d = draft(page);
	await expect(
		page.locator("ion-title", { hasText: "New agent" }).last(),
	).toBeVisible();
	await expect(d.getByRole("heading", { level: 1 })).toContainText(
		/Start an agent in.+on\s*studio/,
	);

	await page.getByTestId("launch-workspace").click();
	const pickerPage = page.getByRole("dialog", { name: "Workspace" });
	await expect(pickerPage).toBeVisible();
	await pickerPage.getByRole("option", { name: "New worktree" }).click();
	await expect(pickerPage).toHaveCount(0);
	await page.getByTestId("launch-base").click();
	const branches = page.getByRole("dialog", { name: "Base branch" });
	await branches
		.getByRole("searchbox", { name: "Search branches..." })
		.fill("zzz");
	await expect(branches.getByText("No branches available")).toBeVisible();
	await branches.getByRole("button", { name: "Back" }).click();
	await expect(branches).toHaveCount(0);

	const box = d.getByRole("textbox", { name: "First message" });
	await box.fill("hello from the phone");
	await page.getByRole("button", { name: "Start agent" }).click();
	const sheet = page.getByRole("dialog", { name: "Prove Human" });
	await expect(sheet).toBeVisible();
	await sheet
		.getByRole("button", { name: /close|cancel/i })
		.first()
		.click();
	await expect(sheet).toHaveCount(0);
	await expect(box).toHaveValue("hello from the phone");
	await expect(page.getByRole("button", { name: "Start agent" })).toBeEnabled();
});

test("a folder-trust dialog shows Waiting in the terminal until answered there", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	await setupPasskey(page, request, context);
	await page.keyboard.press("ControlOrMeta+Alt+KeyN");
	await expect(page).toHaveURL(/#\/new$/);
	await usePath(page, "~/Projects/trust-me");
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	const d = draft(page);
	await expect(
		d.locator(".ds-status-text", { hasText: "Waiting in the terminal" }),
	).toBeVisible({ timeout: 10_000 });
	await expect(d).toContainText(
		"folder trust is open in the new terminal on studio",
	);
	await expect(d.getByText(/tmux attach -t pulsar-/)).toBeVisible();
	await mockPost(request, "launch/answer");
	await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
});

test("a failed start says why and keeps the message for another try", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	await setupPasskey(page, request, context);
	await open(page, "#/new");
	await usePath(page, "~/Projects/will-fail");
	const box = draft(page).getByRole("textbox", { name: "First message" });
	await box.fill("hello there");
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(draft(page).getByRole("alert")).toContainText(
		"Claude Code exited: command not found",
		{ timeout: 10_000 },
	);
	await expect(box).toHaveValue("hello there");
	await expect(page.getByRole("button", { name: "Start agent" })).toBeEnabled();
});

test("reload recovers the launch after its response was lost", async ({
	page,
	request,
	context,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	await setupPasskey(page, request, context);
	await open(page, "#/new");
	await usePath(page, "~/Projects/trust-me");
	let nonce = "";
	let posts = 0;
	await page.route("**/api/v1/agents/launch", async (route) => {
		posts++;
		nonce = route.request().postDataJSON().params.nonce;
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	});
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(
		page.getByRole("button", { name: "Check launch status" }),
	).toBeVisible();
	const receipt = page.waitForRequest((r) =>
		r.url().includes("/api/v1/launches/receipt?"),
	);
	await page.reload();
	const query = new URL((await receipt).url()).searchParams;
	expect(query.get("nonce")).toBe(nonce);
	expect(query.get("machine")).toBe("studio");
	await expect(draft(page).getByText(/tmux attach -t pulsar-/)).toBeVisible();
	expect(posts).toBe(1);
	await mockPost(request, "launch/answer");
	await expect(page).toHaveURL(/#\/a\//);
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("managed sign-in failure offers native launch without sending the draft", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	await page.route("**/api/v1/hello**", async (route) => {
		const response = await route.fetch();
		const hello = await response.json();
		await route.fulfill({
			response,
			json: { ...hello, features: [...hello.features, "session-sharing"] },
		});
	});
	await page.route("**/api/v1/agents/*/sharing", (route) =>
		route.fulfill({ json: { shared: true, revision: 1 } }),
	);
	await setupPasskey(page, request, context);
	await open(page, "#/new");
	await usePath(page, "~/Projects/auth-required");
	const attempts: { native?: true; prompt?: string }[] = [];
	page.on("request", (r) => {
		if (r.url().endsWith("/api/v1/agents/launch"))
			attempts.push(r.postDataJSON().params);
	});
	const box = draft(page).getByRole("textbox", { name: "First message" });
	await box.fill("Keep this first message.");
	await draft(page).getByLabel("Share session").check();
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(draft(page).getByRole("alert")).toContainText("needs sign-in");
	await expect(box).toHaveValue("Keep this first message.");
	expect(attempts).toHaveLength(1);
	await page.reload();
	await expect(draft(page).getByRole("alert")).toContainText("needs sign-in");
	await expect(draft(page).getByLabel("Share session")).toBeChecked();
	await expect(box).toHaveValue("Keep this first message.");
	await page
		.getByRole("button", { name: "Use native terminal on studio" })
		.click();
	await proveInSheet(page);
	await expect(page).toHaveURL(/#\/a\//);
	expect(attempts).toEqual([
		expect.objectContaining({
			prompt: "Keep this first message.",
			shared: true,
		}),
		expect.objectContaining({
			native: true,
			shared: true,
			prompt: "Keep this first message.",
		}),
	]);
});

test("another machine: its own passkey check, no Prove Human sheet", async ({
	page,
	request,
	context,
}) => {
	test.skip(isPhone(), "desktop only");
	await setupPasskey(page, request, context);
	await open(page, "#/new");
	await page.evaluate(() => {
		location.hash = "#/new?machine=desk";
	});
	await expect(page.getByTestId("launch-machine")).toHaveAccessibleName(
		"Machine: desk",
	);
	await expect(page.getByTestId("launch-project")).toHaveAccessibleName(
		/^Project: \w/,
	);
	await page.getByRole("button", { name: "Start agent" }).click();
	await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
	await expect(page.getByRole("dialog", { name: "Prove Human" })).toHaveCount(
		0,
	);
	await expect(page.locator(".d-session-head")).toContainText("desk");
});

test("Cmd-K and a project's menu open the draft", async ({ page }) => {
	test.skip(isPhone(), "desktop only");
	await open(page);
	await page
		.getByRole("navigation", { name: "Main" })
		.getByRole("button", { name: "Search", exact: true })
		.click();
	const list = page.getByRole("listbox", { name: "Results" });
	await page.getByRole("combobox", { name: "Search" }).fill("new agent");
	await list.getByRole("option", { name: "New agent", exact: true }).click();
	await expect(page).toHaveURL(/#\/new$/);

	await page
		.getByRole("navigation", { name: "Main" })
		.getByRole("button", { name: "Search", exact: true })
		.click();
	await page.getByRole("combobox", { name: "Search" }).fill("atlas");
	await list.getByRole("option", { name: "New agent in atlas" }).click();
	await expect(page.getByTestId("launch-project")).toHaveAccessibleName(
		"Project: atlas",
	);

	await page.goto(`${localhostBase()}/`);
	const row = page.locator('[data-node*="billing"]').first();
	await row.click({ button: "right" });
	await page.getByRole("menuitem", { name: "New agent in billing" }).click();
	await expect(page.getByTestId("launch-project")).toHaveAccessibleName(
		"Project: billing",
	);
});

test("first-turn choices are scoped to the launch machine and a refusal keeps the message", async ({
	page,
	request,
}) => {
	await resetPasskeys(request);
	await softAuthenticator(page);
	await page.goto(`${localhostBase()}/#/new?machine=desk`);
	await registerPasskey(page);
	const d = draft(page);
	await expect(d.getByTestId("launch-machine")).toHaveAccessibleName(
		"Machine: desk",
	);
	await expect(d.getByText("First-turn settings")).toHaveCount(0);
	await d.getByTestId("launch-harness").click();
	await page.getByRole("option", { name: /Codex/ }).click();
	await d.getByText("First-turn settings").click();
	await expect(d.locator('datalist option[value="desk-model"]')).toHaveCount(1);
	await expect(d.locator('datalist option[value="studio-model"]')).toHaveCount(
		0,
	);
	const model = d.getByLabel("Model ID");
	await model.fill("studio-model");
	await d.getByLabel("Reasoning effort").fill("high");
	const first = d.getByRole("textbox", { name: "First message" });
	await first.fill("launch settings are ready");
	const start = () => d.getByRole("button", { name: "Start agent" }).click();
	await start();
	await expect(d.getByRole("alert")).toContainText("your message was not sent");
	await expect(first).toHaveValue("launch settings are ready");
	await expect(model).toHaveValue("studio-model");

	await model.fill("desk-model");
	const submitted = page.waitForRequest(
		(r) =>
			r.method() === "POST" &&
			new URL(r.url()).pathname === "/api/v1/agents/launch",
	);
	await start();
	const send = await submitted;
	expect(send.postDataJSON()).toMatchObject({
		machine: "desk",
		params: {
			model: "desk-model",
			effort: "high",
			prompt: "launch settings are ready",
		},
	});
	await expect(page).toHaveURL(/#\/a\//, { timeout: 15_000 });
});
