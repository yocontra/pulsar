import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	openAgent,
	openComposer,
	plusMenu,
} from "./helpers.ts";

const ran = (request: APIRequestContext) =>
	apiGet<Array<{ agent: string; line: string }>>(
		request,
		"/api/v1/__mock/commands",
	);
const send = (composer: Locator) =>
	composer.getByRole("button", { name: /^(?:Send|Queue message)$/ }).click();

async function openSheet(page: Page, composer: Locator) {
	await (await plusMenu(page, composer))
		.getByRole("menuitem", { name: "Skills & Commands" })
		.click();
	const sheet = page.getByTestId("slash-sheet");
	await expect(
		sheet.getByRole("button", { name: "/compact", exact: true }),
	).toBeVisible();
	return sheet;
}

test("child owns its slash catalog and execution; fallback parent hides child catalog", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await openComposer(page, request, "name=apparish-auth");
	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	const child = `${items.find((r) => r.subagents?.total)!.id}/sub:ses_mockkid`;
	await page.goto(`/#/s/${encodeURIComponent(child)}`);
	const composer = page
		.locator("[data-subagent-page]")
		.last()
		.locator(".composer");
	if (phone) {
		await (await plusMenu(page, composer))
			.getByRole("menuitem", { name: "Skills & Commands" })
			.click();
		const sheet = page.getByTestId("slash-sheet");
		await expect(sheet.getByText("Child-only test skill")).toBeVisible();
		await sheet
			.getByRole("button", { name: "/child-check", exact: true })
			.click();
	} else {
		await composer.locator(".composer-input").fill("/child");
		await expect(page.getByRole("listbox", { name: "Commands" })).toContainText(
			"Child-only test skill",
		);
		await composer.locator(".composer-input").press("Enter");
	}
	await expect(composer.locator(".composer-input")).toHaveValue(
		"/child-check ",
	);
	await send(composer);
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran /child-check" }),
	).toBeVisible();
	expect(
		(await ran(request)).filter((r) => r.line.trim() === "/child-check"),
	).toMatchObject([{ agent: child }]);

	await page.goto(
		`/#/s/${encodeURIComponent(`${await agentId(request, "name=apparish-auth")}/sub:a1explore`)}`,
	);
	await expect(page.locator('[data-messaging="parent"]')).toBeVisible();
	if (phone)
		await expect(
			(await plusMenu(page, composer)).getByRole("menuitem", {
				name: "Skills & Commands",
			}),
		).toHaveCount(0);
	else {
		await composer.locator(".composer-input").fill("/child");
		await expect(page.getByRole("listbox", { name: "Commands" })).toHaveCount(
			0,
		);
	}
});

test("slash commands run, Send as text sends prose, Prove Human gates unproven, and mode switches", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const id = await agentId(request, "name=apparish-auth");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("/compa");
	await expect(
		page.getByRole("listbox", { name: "Commands" }).getByRole("option").first(),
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
	expect(await ran(request)).toContainEqual({
		agent: id,
		line: "/compact keep the API notes",
	});

	const before = (await ran(request)).length;
	await field.fill("/compact is the command I mean");
	await composer
		.getByTestId("slash-note")
		.getByRole("button", { name: "Send as text" })
		.click();
	await send(composer);
	await expect(
		page.getByText("/compact is the command I mean").first(),
	).toBeVisible();
	expect((await ran(request)).length).toBe(before);

	if (phone) {
		await page.evaluate(() =>
			document.documentElement.style.setProperty("--sab", "34px"),
		);
		const sheet = await openSheet(page, composer);
		await sheet
			.locator(".p-sheet-body")
			.evaluate((b) => (b.scrollTop = b.scrollHeight));
		const limit = (await page.evaluate(() => innerHeight)) - 34;
		// Polls, because the sheet can still be moving up.
		await expect
			.poll(async () => {
				const box = await sheet.locator(".slash-row").last().boundingBox();
				return box ? box.y + box.height : Number.POSITIVE_INFINITY;
			})
			.toBeLessThanOrEqual(limit);
		await sheet.getByPlaceholder("Search commands and skills").fill("recap");
		await sheet
			.getByRole("button", { name: "Run /recap", exact: true })
			.click();
		expect(await ran(request)).toContainEqual({ agent: id, line: "/recap" });
		await composer.getByTestId("mode-chip").click();
		await page.getByRole("button", { name: "Plan", exact: true }).click();
	} else {
		await composer.getByTestId("mode-chip").click();
		await page
			.getByTestId("mode-menu")
			.getByRole("menuitemradio", { name: /Plan/ })
			.click();
	}
	await expect(page.getByText("apparish-auth is in Plan mode")).toBeVisible();

	await openAgent(page, request, "name=apparish-auth", { ready: true });
	const unproven = page.locator(".composer").last();
	await unproven.locator(".composer-input").fill("/recap");
	await send(unproven);
	await expect(
		page.getByRole("dialog", { name: "Confirm it's you" }),
	).toContainText("run a command in its terminal");
});

for (const [current, policyLive, expected] of [
	["default", true, "YOLO"],
	["plan", false, "Plan · YOLO (last seen)"],
] as const) {
	test(`mode button distinguishes work mode from permissions for ${expected}`, async ({
		page,
		request,
	}) => {
		await page.route("**/agents/*/modes", async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				response,
				json: {
					...(await response.json()),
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
		const composer = await openComposer(page, request, "name=apparish-auth");
		const chip = composer.getByTestId("mode-chip");
		await expect(chip).toHaveText(expected);
		await chip.click();
		await expect(
			page.getByRole(isPhone() ? "button" : "menuitemcheckbox", {
				name: isPhone() ? "Turn off YOLO" : /^YOLO/,
			}),
		).toHaveCount(1);
		await expect(page.getByRole("menuitemradio", { name: "YOLO" })).toHaveCount(
			0,
		);
		const option = page.getByRole(isPhone() ? "button" : "menuitemradio", {
			name: /Default work mode/,
		});
		await expect(option).toBeVisible();
		if (isPhone()) {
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
	page,
	request,
}) => {
	const composer = await openComposer(
		page,
		request,
		"name=codex@apparish branch=feat/billing",
	);
	const field = composer.locator(".composer-input");
	let release = () => {};
	const held = new Promise<void>((ok) => {
		release = ok;
	});
	await page.route("**/api/v1/send", async (route) => {
		await held;
		await route.continue();
	});
	const lines: string[] = [];
	await page.route("**/command", (route) => {
		lines.push(route.request().postDataJSON().line);
	});
	await field.fill("hello first");
	await send(composer);
	await expect(field).toHaveValue("");
	await field.fill("/compact now");
	await send(composer);
	await expect.poll(() => lines.length).toBe(1);
	const receipt = page.waitForResponse("**/api/v1/send");
	release();
	await (await receipt).finished();
	await page.waitForTimeout(300);
	await field.press("ControlOrMeta+Enter");
	await page.waitForTimeout(300);
	expect(lines).toEqual(["/compact now"]);
	await expect(composer.locator('button[type="submit"]')).toBeDisabled();
});

test("the phone command sheet keeps the typed message as the arguments", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "Only the phone has the sheet.");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	for (const [typed, want] of [
		["fix the login bug", "/compact fix the login bug"],
		["/cle keep this", "/compact keep this"],
	] as const) {
		await field.fill(typed);
		const sheet = await openSheet(page, composer);
		await sheet.getByRole("button", { name: "/compact", exact: true }).click();
		await expect(field).toHaveValue(want);
		await expect(sheet).toBeHidden();
	}
});
