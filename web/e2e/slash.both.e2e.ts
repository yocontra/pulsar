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

test("the exact child owns its slash catalog and execution", async ({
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
	const child = `${items.find((row) => row.subagents?.total)!.id}/sub:ses_mockkid`;
	await page.goto(`/#/s/${encodeURIComponent(child)}`);
	const composer = page
		.locator("[data-subagent-page]")
		.last()
		.locator(".composer");
	if (phone) {
		const sheet = await (async () => {
			await (await plusMenu(page, composer))
				.getByRole("menuitem", { name: "Skills & Commands" })
				.click();
			return page.getByTestId("slash-sheet");
		})();
		await expect(sheet.getByText("Child-only test skill")).toBeVisible();
		await sheet
			.getByRole("button", { name: "/child-check", exact: true })
			.click();
	} else {
		const field = composer.locator(".composer-input");
		await field.fill("/child");
		await expect(page.getByRole("listbox", { name: "Commands" })).toContainText(
			"Child-only test skill",
		);
		await field.press("Enter");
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
	const fallback = await agentId(request, "name=apparish-auth");
	await page.goto(`/#/s/${encodeURIComponent(`${fallback}/sub:a1explore`)}`);
	await expect(page.locator('[data-messaging="parent"]')).toBeVisible();
	if (phone) {
		const menu = await plusMenu(page, composer);
		await expect(
			menu.getByRole("menuitem", { name: "Skills & Commands" }),
		).toHaveCount(0);
	} else {
		await composer.locator(".composer-input").fill("/child");
		await expect(page.getByRole("listbox", { name: "Commands" })).toHaveCount(
			0,
		);
	}
});

test("/ opens menu, runs command, Send as text sends message, and Prove Human gates unproven run", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const id = await agentId(request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("/compa");
	const menu = page.getByRole("listbox", { name: "Commands" });
	await expect(menu.getByRole("option").first()).toContainText("/compact");
	await field.press("Enter");
	await expect(field).toHaveValue("/compact ");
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

	const countBefore = (await ran(request)).length;
	await field.fill("/compact is the command I mean");
	const note = composer.getByTestId("slash-note");
	await note.getByRole("button", { name: "Send as text" }).click();
	await send(composer);
	await expect(
		page.getByText("/compact is the command I mean").first(),
	).toBeVisible();
	expect((await ran(request)).length).toBe(countBefore);

	await openAgent(page, request, "name=apparish-auth", { ready: true });
	const unproven = page.locator(".composer").last();
	await unproven.locator(".composer-input").fill("/recap");
	await send(unproven);
	const prove = page.getByRole("dialog", { name: "Prove Human" });
	await expect(prove).toContainText("run a command in its terminal");
	await page.keyboard.press("Escape");
	await expect(prove).toHaveCount(0);
	expect((await ran(request)).length).toBe(countBefore);
});

test("desktop mode chip switches Claude Code mode", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const chip = composer.getByTestId("mode-chip");
	await expect(chip).toHaveText("Manual");
	await chip.click();
	const menu = page.getByTestId("mode-menu");
	await expect(menu.getByRole("menuitemradio")).toHaveText([
		/Manual/,
		/Accept edits/,
		/Plan/,
		/Bypass permissions/,
		/Auto/,
	]);
	await menu.getByRole("menuitemradio", { name: /Plan/ }).click();
	await expect(page.getByText("apparish-auth is in Plan mode")).toBeVisible();
	await expect(chip).toHaveText("Plan");
});

test("phone command sheet, scroll clearance, mode chip, and More -> Mode", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const id = await agentId(request, "name=apparish-auth");
	const composer = await openComposer(page, request, "name=apparish-auth");
	await page.evaluate(() =>
		document.documentElement.style.setProperty("--sab", "34px"),
	);
	const sheet = await openSheet(page, composer);
	await expect(
		page.getByRole("dialog", { name: "Skills & Commands" }),
	).toBeVisible();
	const body = sheet.locator(".p-sheet-body");
	await body.evaluate((b) => {
		b.scrollTop = b.scrollHeight;
	});
	const last = sheet.locator(".slash-row").last();
	const box = (await last.boundingBox())!;
	expect(box.y + box.height).toBeLessThanOrEqual(
		(await page.evaluate(() => innerHeight)) - 34,
	);
	await sheet.getByPlaceholder("Search commands and skills").fill("ship");
	await sheet.getByRole("button", { name: "/ship", exact: true }).click();
	await expect(composer.locator(".composer-input")).toHaveValue("/ship ");
	await openSheet(page, composer);
	await sheet.getByPlaceholder("Search commands and skills").fill("recap");
	await sheet.getByRole("button", { name: "Run /recap", exact: true }).click();
	expect(await ran(request)).toContainEqual({ agent: id, line: "/recap" });

	const codex = await openComposer(page, request, "name=codex@apparish");
	await codex.getByTestId("mode-chip").click();
	await page.getByRole("button", { name: "Plan", exact: true }).click();
	await expect(page.getByText("codex@apparish is in Plan mode")).toBeVisible();

	await openComposer(page, request, "name=chat-blocks");
	await page
		.getByTestId("agent-actions")
		.getByRole("button", { name: "More", exact: true })
		.click();
	await page.getByRole("menuitem", { name: "Mode…" }).click();
	await expect(page.getByText(/^Now: Manual/)).toBeVisible();
	await page.getByRole("button", { name: "Accept edits", exact: true }).click();
	await expect(
		page.getByText("chat-blocks is in Accept edits mode"),
	).toBeVisible();
});
