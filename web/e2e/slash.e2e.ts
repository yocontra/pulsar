import type { APIRequest, Locator, Screen } from "e2e";
import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	openAgent,
	openComposer,
	plusMenu,
} from "./helpers.ts";

const ran = (request: APIRequest) =>
	apiGet<Array<{ agent: string; line: string }>>(
		request,
		"/api/v1/__mock/commands",
	);
const send = (composer: Locator) =>
	composer.getByRole("button", { name: /^(?:Send|Queue message)$/ }).click();

async function openSheet(screen: Screen, composer: Locator) {
	await (await plusMenu(screen, composer))
		.getByRole("menuitem", { name: "Skills & Commands" })
		.click();
	const sheet = screen.getByTestId("slash-sheet");
	await expect(sheet.getByRole("button", { name: "/compact" })).toBeVisible();
	return sheet;
}

test("child owns its slash catalog and execution; fallback parent hides child catalog", async ({
	browser,
	screen,
	request,
}) => {
	await openComposer(browser, request, "name=apparish-auth");
	const phone = await isPhone(browser);
	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	const child = `${items.find((r) => r.subagents?.total)!.id}/sub:ses_mockkid`;
	await browser.goto(`/#/s/${encodeURIComponent(child)}`);
	const composer = browser.locator("[data-subagent-page] .composer").last();
	const field = browser
		.locator("[data-subagent-page] .composer .composer-input")
		.last();
	if (phone) {
		await (await plusMenu(screen, composer))
			.getByRole("menuitem", { name: "Skills & Commands" })
			.click();
		const sheet = screen.getByTestId("slash-sheet");
		await expect(sheet.getByText("Child-only test skill")).toBeVisible();
		await sheet.getByRole("button", { name: "/child-check" }).click();
	} else {
		await field.fill("/child");
		await expect(
			screen.getByRole("listbox", { name: "Commands" }),
		).toContainText("Child-only test skill");
		await field.press("Enter");
	}
	await expect(field).toHaveValue("/child-check ");
	await send(composer);
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran /child-check" }),
	).toBeVisible();
	expect(
		(await ran(request)).filter((r) => r.line.trim() === "/child-check"),
	).toMatchObject([{ agent: child }]);

	await browser.goto(
		`/#/s/${encodeURIComponent(`${await agentId(request, "name=apparish-auth")}/sub:a1explore`)}`,
	);
	await expect(browser.locator('[data-messaging="parent"]')).toBeVisible();
	if (phone)
		await expect(
			(await plusMenu(screen, composer)).getByRole("menuitem", {
				name: "Skills & Commands",
			}),
		).toHaveCount(0);
	else {
		await field.fill("/child");
		await expect(screen.getByRole("listbox", { name: "Commands" })).toHaveCount(
			0,
		);
	}
});

test("slash commands run, Send as text sends prose, Prove Human gates unproven, and mode switches", async ({
	browser,
	screen,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	const composer = await openComposer(browser, request, "name=apparish-auth");
	const phone = await isPhone(browser);
	const field = browser.locator(".composer .composer-input").last();
	await field.click();
	await field.pressSequentially("/compa");
	await expect(
		screen
			.getByRole("listbox", { name: "Commands" })
			.getByRole("option")
			.first(),
	).toContainText("/compact");
	await field.press("Enter");
	await field.pressSequentially("keep the API notes");
	await expect(composer.getByTestId("slash-note")).toContainText(
		"Runs /compact in apparish-auth's session",
	);
	await send(composer);
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran" }),
	).toContainText("Ran /compact");
	expect(await ran(request)).toEqual(
		expect.arrayContaining([
			{ agent: id, line: "/compact keep the API notes" },
		]),
	);

	const before = (await ran(request)).length;
	await field.fill("/compact is the command I mean");
	await composer
		.getByTestId("slash-note")
		.getByRole("button", { name: "Send as text" })
		.click();
	await send(composer);
	await expect(
		screen.getByText("/compact is the command I mean").first(),
	).toBeVisible();
	expect((await ran(request)).length).toBe(before);

	if (phone) {
		const sheet = await openSheet(screen, composer);
		await sheet.getByPlaceholder("Search commands and skills").fill("recap");
		await sheet.getByRole("button", { name: "Run /recap" }).click();
		expect(await ran(request)).toEqual(
			expect.arrayContaining([{ agent: id, line: "/recap" }]),
		);
		await composer.getByTestId("mode-chip").click();
		await screen.getByRole("button", { name: "Plan" }).click();
	} else {
		await composer.getByTestId("mode-chip").click();
		await screen
			.getByTestId("mode-menu")
			.getByRole("menuitemradio", { name: /Plan/ })
			.click();
	}
	await expect(screen.getByText("apparish-auth is in Plan mode")).toBeVisible();

	await openAgent(browser, request, "name=apparish-auth", { ready: true });
	const unproven = browser.locator(".composer").last();
	await browser.locator(".composer .composer-input").last().fill("/recap");
	await send(unproven);
	await expect(
		screen.getByRole("dialog", { name: "Confirm it's you" }),
	).toContainText("run a command in its terminal");
});

for (const [current, policyLive, expected] of [
	["default", true, "YOLO"],
	["plan", false, "Plan · YOLO (last seen)"],
] as const) {
	test(`mode button distinguishes work mode from permissions for ${expected}`, async ({
		browser,
		screen,
		request,
	}) => {
		await browser.route("**/agents/*/modes", async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				status: response.status,
				headers: response.headers,
				json: {
					...((await response.json()) as Record<string, unknown>),
					current,
					live: true,
					canSwitch: true,
					nativeYolo: true,
					policyLive,
					yolo: true,
					modes: [
						{ id: "yolo", label: "YOLO" },
						{ id: "default", label: "Default" },
						{ id: "plan", label: "Plan" },
					],
				},
			});
		});
		const composer = await openComposer(browser, request, "name=apparish-auth");
		const phone = await isPhone(browser);
		const chip = composer.getByTestId("mode-chip");
		await expect(chip).toHaveText(expected);
		await chip.click();
		await expect(
			screen.getByRole(phone ? "button" : "menuitemcheckbox", {
				name: phone ? "Turn off YOLO" : /^YOLO/,
			}),
		).toHaveCount(1);
		await expect(
			screen.getByRole("menuitemradio", { name: "YOLO" }),
		).toHaveCount(0);
		const option = screen.getByRole(phone ? "button" : "menuitemradio", {
			name: /Default work mode/,
		});
		await expect(option).toBeVisible();
		if (phone) {
			if (current === "default")
				await expect(option).toHaveAttribute("aria-current", "true");
			else await expect(option).not.toHaveAttribute("aria-current", "true");
			await expect(option).toHaveText("Default work mode");
		} else
			await expect(option).toHaveAttribute(
				"aria-checked",
				String(current === "default"),
			);
	});
}

test("a receipt that arrives late does not free a command that still runs", async ({
	browser,
	request,
}) => {
	const composer = await openComposer(
		browser,
		request,
		"name=codex@apparish branch=feat/billing",
	);
	const field = browser.locator(".composer .composer-input").last();
	const sendHold = Promise.withResolvers<void>();
	const cmdHold = Promise.withResolvers<void>();
	await browser.route("**/api/v1/send", async (route) => {
		await sendHold.promise;
		await route.continue();
	});
	const lines: string[] = [];
	await browser.route("**/command", async (route) => {
		lines.push(JSON.parse(route.request.postData ?? "{}").line);
		await cmdHold.promise;
		await route.abort().catch(() => {});
	});
	try {
		await field.fill("hello first");
		await send(composer);
		await expect(field).toHaveValue("");
		await field.fill("/compact now");
		await send(composer);
		await expect.poll(() => lines.length).toBe(1);
		const receipt = browser.waitForResponse("**/api/v1/send");
		sendHold.resolve();
		await receipt;
		await field.press("ControlOrMeta+Enter");
		expect(lines).toEqual(["/compact now"]);
		await expect(
			browser.locator('.composer button[type="submit"]').last(),
		).toBeDisabled();
	} finally {
		cmdHold.resolve();
	}
});

test("commands button runs one-tap, arg-input, and drastic commands", async ({
	browser,
	screen,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	const composer = await openComposer(browser, request, "name=apparish-auth");
	const phone = await isPhone(browser);
	if (phone) {
		const sheet = await openSheet(screen, composer);
		await sheet.getByPlaceholder("Search commands and skills").fill("rename");
		await sheet
			.getByRole("button", { name: "Configure and run /rename" })
			.click();
		const runner = sheet.getByTestId("sheet-command-runner");
		await expect(runner).toBeVisible();
		await runner.getByLabel("Arguments for /rename").fill("Mobile Title");
		await runner.getByRole("button", { name: "Run /rename" }).click();
		expect(await ran(request)).toEqual(
			expect.arrayContaining([{ agent: id, line: "/rename Mobile Title" }]),
		);

		const sheet2 = await openSheet(screen, composer);
		await sheet2.getByPlaceholder("Search commands and skills").fill("clear");
		await sheet2
			.getByRole("button", { name: "Configure and run /clear" })
			.click();
		await sheet2
			.getByTestId("sheet-command-runner")
			.getByRole("button", { name: "Confirm /clear" })
			.click();
		expect(await ran(request)).toEqual(
			expect.arrayContaining([{ agent: id, line: "/clear" }]),
		);
		return;
	}

	const chip = composer.getByTestId("commands-chip");
	await expect(chip).toBeVisible();
	await chip.click();
	const palette = screen.getByTestId("commands-palette");
	await expect(palette).toBeVisible();
	await expect(palette).toContainText("commands");

	const search = palette.getByLabel("Filter commands and skills");
	await search.fill("recap");
	await palette.getByRole("button", { name: /^\/recap\b/ }).click();
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran /recap" }),
	).toBeVisible();
	expect(await ran(request)).toEqual(
		expect.arrayContaining([{ agent: id, line: "/recap" }]),
	);

	await chip.click();
	await palette.getByLabel("Filter commands and skills").fill("rename");
	await palette.getByRole("button", { name: /^\/rename\b/ }).click();
	const runner = palette.getByTestId("command-runner");
	await expect(runner).toBeVisible();
	await runner.getByLabel("Arguments for /rename").fill("Auth Cleanup");
	await runner.getByRole("button", { name: "Run /rename" }).click();
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran /rename" }),
	).toBeVisible();
	expect(await ran(request)).toEqual(
		expect.arrayContaining([{ agent: id, line: "/rename Auth Cleanup" }]),
	);

	await chip.click();
	await palette.getByLabel("Filter commands and skills").fill("clear");
	await palette.getByRole("button", { name: /^\/clear\b/ }).click();
	const confirm = palette.getByTestId("command-runner");
	await expect(confirm).toContainText("Run /clear in apparish-auth?");
	await confirm.getByRole("button", { name: "Confirm /clear" }).click();
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran /clear" }),
	).toBeVisible();
	expect(await ran(request)).toEqual(
		expect.arrayContaining([{ agent: id, line: "/clear" }]),
	);
});
