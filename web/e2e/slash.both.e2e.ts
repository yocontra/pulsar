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
		const menu = await plusMenu(page, composer);
		await menu.getByRole("menuitem", { name: "Skills & Commands" }).click();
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
		const body = sheet.locator(".p-sheet-body");
		await body.evaluate((b) => (b.scrollTop = b.scrollHeight));
		const box = (await sheet.locator(".slash-row").last().boundingBox())!;
		expect(box.y + box.height).toBeLessThanOrEqual(
			(await page.evaluate(() => innerHeight)) - 34,
		);
		await sheet.getByPlaceholder("Search commands and skills").fill("recap");
		await sheet
			.getByRole("button", { name: "Run /recap", exact: true })
			.click();
		expect(await ran(request)).toContainEqual({ agent: id, line: "/recap" });
		await composer.getByTestId("mode-chip").click();
		await page.getByRole("button", { name: "Plan", exact: true }).click();
		await expect(page.getByText("apparish-auth is in Plan mode")).toBeVisible();
	} else {
		const chip = composer.getByTestId("mode-chip");
		await chip.click();
		await expect(
			page.getByTestId("mode-menu").getByRole("menuitemradio"),
		).toHaveText([
			/Manual/,
			/Accept edits/,
			/Plan/,
			/Bypass permissions/,
			/Auto/,
		]);
		await page
			.getByTestId("mode-menu")
			.getByRole("menuitemradio", { name: /Plan/ })
			.click();
		await expect(page.getByText("apparish-auth is in Plan mode")).toBeVisible();
	}

	await openAgent(page, request, "name=apparish-auth", { ready: true });
	const unproven = page.locator(".composer").last();
	await unproven.locator(".composer-input").fill("/recap");
	await send(unproven);
	await expect(page.getByRole("dialog", { name: "Prove Human" })).toContainText(
		"run a command in its terminal",
	);
	await page.keyboard.press("Escape");
});
