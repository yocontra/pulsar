import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	mockRealtime,
	openAgent,
	openComposer,
	plusMenu,
	restoreMock,
} from "./helpers.ts";

/**
 * Slash commands and modes in the composer (web/src/features/slash): the
 * `/` menu, phone `+ → Skills & Commands` sheet, a command line running in
 * the agent's session (an acting op), "Send as text", and the mode chip.
 */

const ran = (request: APIRequestContext) =>
	apiGet<Array<{ agent: string; line: string }>>(
		request,
		"/api/v1/__mock/commands",
	);

async function openUnproven(
	page: Page,
	request: APIRequestContext,
	selector: string,
) {
	await openAgent(page, request, selector, { ready: true });
	const composer = page.locator(".composer").last();
	await expect(composer.locator(".composer-input")).toBeVisible();
	return composer;
}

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

async function scrollToEnd(sheet: Locator) {
	const body = sheet.locator(".p-sheet-body");
	await body.evaluate((b) => {
		b.scrollTop = b.scrollHeight;
	});
	await expect
		.poll(() =>
			body.evaluate((b) => b.scrollTop + b.clientHeight >= b.scrollHeight - 1),
		)
		.toBe(true);
	const last = sheet.locator(".slash-row").last();
	return (await last.boundingBox())!.y + (await last.boundingBox())!.height;
}

const insets = (page: Page, v: { sab?: number; kb?: number }) =>
	page.evaluate(({ sab, kb }) => {
		const r = document.documentElement.style;
		if (sab !== undefined) r.setProperty("--sab", `${sab}px`);
		if (kb !== undefined) r.setProperty("--kb", `${kb}px`);
	}, v);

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
	const root = items.find((row) => row.subagents?.total)!;
	const child = `${root.id}/sub:ses_mockkid`;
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
		await expect(
			sheet.getByRole("button", { name: "/compact", exact: true }),
		).toHaveCount(0);
		await sheet
			.getByRole("button", { name: "/child-check", exact: true })
			.click();
		await expect(composer.locator(".composer-input")).toHaveValue(
			"/child-check ",
		);
		await send(composer);
	} else {
		const field = composer.locator(".composer-input");
		await field.fill("/child");
		const list = page.getByRole("listbox", { name: "Commands" });
		await expect(list).toContainText("Child-only test skill");
		await field.press("Enter");
		await expect(field).toHaveValue("/child-check ");
		await send(composer);
	}
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran /child-check" }),
	).toBeVisible();
	const runs = (await ran(request)).filter(
		({ line }) => line.trim() === "/child-check",
	);
	expect(runs).toHaveLength(1);
	expect(runs[0]?.agent).toBe(child);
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

test("/ opens the menu; Enter inserts; the line runs in the session", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const id = await agentId(request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("/");
	const menu = page.getByRole("listbox", { name: "Commands" });
	await expect(menu).toBeVisible();
	await expect(menu).toContainText("/compact");
	await field.pressSequentially("gh");
	await expect(menu).toContainText("plugin skill");
	await field.press("Backspace");
	await field.press("Backspace");
	await field.pressSequentially("compa");
	await expect(menu.getByRole("option").first()).toContainText("/compact");
	await field.press("Enter");
	await expect(menu).toHaveCount(0);
	await expect(field).toHaveValue("/compact ");
	await field.fill("/rec");
	await expect(menu).toContainText("/recap");
	await field.fill("/compact ");
	await field.pressSequentially("keep the API notes");
	const note = composer.getByTestId("slash-note");
	await expect(note).toContainText("Runs /compact in apparish-auth's session");
	await send(composer);
	await expect(
		composer.getByRole("status").filter({ hasText: "Ran" }),
	).toContainText("Ran /compact");
	await expect(field).toHaveValue("");
	expect(await ran(request)).toContainEqual({
		agent: id,
		line: "/compact keep the API notes",
	});
});

test("advertised arguments fill the command draft", async ({
	page,
	request,
}) => {
	await page.route("**/api/v1/agents/*/commands", async (route) => {
		const response = await route.fetch();
		const catalog = await response.json();
		await route.fulfill({
			response,
			json: {
				...catalog,
				commands: catalog.commands.map((c: { name: string }) =>
					c.name === "compact"
						? {
								...c,
								argumentChoices: [{ value: "api", label: "API notes" }],
							}
						: c,
				),
			},
		});
	});
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.fill("/compact ");
	await composer
		.getByRole("combobox", { name: "Argument for /compact" })
		.selectOption("api");
	await expect(field).toHaveValue("/compact api");
	await send(composer);
	await expect(field).toHaveValue("");
	expect(await ran(request)).toContainEqual({
		agent: await agentId(request, "name=apparish-auth"),
		line: "/compact api",
	});
});

test("an open command menu follows the session from busy to idle", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	let busy = true;
	await mockRealtime(request, { action: "status", id, status: "busy" });
	try {
		await page.route("**/api/v1/agents/*/commands", async (route) => {
			const response = await route.fetch();
			await route.fulfill({
				response,
				json: {
					...(await response.json()),
					runnable: !busy,
					reason: busy ? "Wait for the current turn" : undefined,
				},
			});
		});
		const composer = await openComposer(page, request, "name=apparish-auth");
		await composer.locator(".composer-input").fill("/");
		const menu = page.getByRole("listbox", { name: "Commands" });
		await expect(menu).toContainText("Wait for the current turn");
		busy = false;
		await mockRealtime(request, { action: "status", id, status: "idle" });
		await expect(menu).not.toContainText("Wait for the current turn");
		await expect(menu).toContainText("/compact");
	} finally {
		await restoreMock(request);
	}
});

test("a provider-reported read-only mode is visible without selectable modes", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	await page.route("**/api/v1/agents/*/modes", (route) =>
		route.fulfill({
			json: {
				agentId: id,
				current: "goal",
				live: true,
				canSwitch: false,
				modes: [],
				reason: "Manage this mode in the terminal.",
			},
		}),
	);
	await openComposer(page, request, "name=apparish-auth");
	const chip = page.getByTestId("mode-chip");
	await expect(chip).toHaveText("goal");
	await chip.click();
	await expect(
		page
			.getByText("Manage this mode in the terminal.", { exact: false })
			.last(),
	).toBeVisible();
});

test("an open menu follows a provider command replacement at idle", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	const publish = (revision?: string) =>
		mockRealtime(request, { action: "controls", id, revision });
	let name = "first-provider-command";
	await publish("1111111111111111");
	try {
		await page.route("**/api/v1/agents/*/commands", async (route) => {
			try {
				const response = await route.fetch();
				const body = await response.json();
				await route.fulfill({
					response,
					json: {
						...body,
						runnable: true,
						commands: [{ name, description: name, source: "agent" }],
					},
				});
			} catch {
				await route.abort().catch(() => {});
			}
		});
		const composer = await openComposer(page, request, "name=apparish-auth");
		await composer.locator(".composer-input").fill("/");
		const menu = page.getByRole("listbox", { name: "Commands" });
		await expect(menu).toContainText("/first-provider-command");
		name = "second-provider-command";
		await publish("2222222222222222");
		await expect(menu).toContainText("/second-provider-command");
		await expect(menu).not.toContainText("/first-provider-command");
	} finally {
		await page.unroute("**/api/v1/agents/*/commands").catch(() => {});
		await publish();
	}
});

test("reopening the picker loads commands advertised after startup", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	let first = true;
	await page.route("**/api/v1/agents/*/commands", async (route) => {
		if (!first) return route.continue();
		first = false;
		const response = await route.fetch();
		await route.fulfill({
			response,
			json: {
				...(await response.json()),
				commands: [],
				runnable: false,
				reason: "Starting session",
			},
		});
	});
	const field = composer.locator(".composer-input");
	await field.fill("/");
	const menu = page.getByRole("listbox", { name: "Commands" });
	await expect(composer).toContainText("Starting session");
	await field.fill("");
	await expect(menu).toHaveCount(0);
	await field.fill("/");
	await expect(menu).toContainText("/compact");
});

test("fuzzy match, Escape, and a dialog-only command is not offered", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("/rev");
	const menu = page.getByRole("listbox", { name: "Commands" });
	await expect(menu).toContainText("/gh:review");
	await field.press("Escape");
	await expect(menu).toHaveCount(0);
	await field.fill("");
	await field.pressSequentially("/config");
	const config = menu
		.getByRole("option")
		.filter({ hasText: "/config" })
		.first();
	await expect(config).toHaveAttribute("aria-disabled", "true");
	await expect(config).toContainText("only the terminal can answer");
});

test("Send as text sends a / message as a message", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const before = (await ran(request)).length;
	const field = composer.locator(".composer-input");
	await field.click();
	await field.fill("/compact is the command I mean");
	const note = composer.getByTestId("slash-note");
	await note.getByRole("button", { name: "Send as text" }).click();
	await expect(note).toContainText("Sends as a message.");
	await send(composer);
	await expect(
		page.getByText("/compact is the command I mean").first(),
	).toBeVisible();
	expect((await ran(request)).length).toBe(before);
});

test("without a passkey session a command asks for Prove Human; cancel runs nothing", async ({
	page,
	request,
}) => {
	const composer = await openUnproven(page, request, "name=apparish-auth");
	const before = (await ran(request)).length;
	const field = composer.locator(".composer-input");
	await field.click();
	await field.fill("/recap");
	await send(composer);
	const prove = page.getByRole("dialog", { name: "Prove Human" });
	await expect(prove).toBeVisible();
	await expect(prove).toContainText("run a command in its terminal");
	await page.keyboard.press("Escape");
	await expect(prove).toHaveCount(0);
	await expect(field).toHaveValue("/recap");
	expect((await ran(request)).length).toBe(before);
});

test("the mode chip switches Claude Code's mode", async ({ page, request }) => {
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

test("switching a mode without a passkey session asks for Prove Human; cancel keeps it", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const composer = await openUnproven(page, request, "name=chat-blocks");
	const chip = composer.getByTestId("mode-chip");
	await expect(chip).toHaveText("Manual");
	await chip.click();
	await page
		.getByTestId("mode-menu")
		.getByRole("menuitemradio", { name: /Accept edits/ })
		.click();
	const prove = page.getByRole("dialog", { name: "Prove Human" });
	await expect(prove).toBeVisible();
	await expect(prove).toContainText("switch an agent's mode");
	await page.keyboard.press("Escape");
	await expect(prove).toHaveCount(0);
	await expect(chip).toHaveText("Manual");
});

test("the keyboard reaches the last skill in a large catalog", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	await page.route("**/api/v1/agents/*/commands", async (route) => {
		const response = await route.fetch();
		const catalog = await response.json();
		catalog.commands = Array.from({ length: 220 }, (_, i) => ({
			name: `skill-${String(i).padStart(3, "0")}`,
			skill: true,
			description: "Project skill",
			source: "project",
		}));
		await route.fulfill({ response, json: catalog });
	});
	const field = composer.locator(".composer-input");
	await field.fill("/");
	const options = page
		.getByRole("listbox", { name: "Commands" })
		.getByRole("option");
	await expect(options).toHaveCount(220);
	await field.press("ArrowUp");
	await expect(options.last()).toHaveAttribute("aria-selected", "true");
	await field.press("Tab");
	await expect(field).toHaveValue("/skill-219 ");
});

test("+ → Skills & Commands opens the command sheet: search, tap inserts, Run sends", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const id = await agentId(request, "name=apparish-auth");
	const sheet = await openSheet(page, composer);
	await expect(
		page.getByRole("dialog", { name: "Skills & Commands" }),
	).toBeVisible();
	await sheet.getByPlaceholder("Search commands and skills").fill("ship");
	await sheet.getByRole("button", { name: "/ship", exact: true }).click();
	await expect(composer.locator(".composer-input")).toHaveValue("/ship ");
	await openSheet(page, composer);
	await sheet.getByPlaceholder("Search commands and skills").fill("recap");
	await sheet.getByRole("button", { name: "Run /recap", exact: true }).click();
	await expect(
		page.getByText("Ran /recap in apparish-auth's session"),
	).toBeVisible();
	expect(await ran(request)).toContainEqual({ agent: id, line: "/recap" });
});

test("browse the full skill catalog on a phone", async ({ page, request }) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	await page.route("**/api/v1/agents/*/commands", async (route) => {
		const response = await route.fetch();
		const catalog = await response.json();
		catalog.commands = [
			catalog.commands.find((c: { name: string }) => c.name === "compact"),
			...Array.from({ length: 220 }, (_, i) => ({
				name: `skill-${String(i).padStart(3, "0")}`,
				skill: true,
				description: "Project skill",
				source: "project",
			})),
		];
		await route.fulfill({ response, json: catalog });
	});
	const sheet = await openSheet(page, composer);
	const last = sheet.getByRole("button", { name: "/skill-219", exact: true });
	await expect(last).toHaveCount(0);
	await sheet.getByRole("button", { name: "Show 100 more" }).click();
	await sheet.getByRole("button", { name: "Show 21 more" }).click();
	await last.click();
	await expect(composer.locator(".composer-input")).toHaveValue("/skill-219 ");
});

test("a command run from the sheet keeps the draft and shows the delivery receipt", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.fill("Draft for later");
	const receipt = "Skill request queued for this session’s next inbox check.";
	await page.route("**/api/v1/agents/*/command", async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			json: { ...(await response.json()), detail: receipt },
		});
	});
	const sheet = await openSheet(page, composer);
	await sheet.getByPlaceholder("Search commands and skills").fill("recap");
	await sheet.getByRole("button", { name: "Run /recap", exact: true }).click();
	await expect(
		composer.getByRole("status").filter({ hasText: receipt }),
	).toBeVisible();
	await expect(field).toHaveValue("Draft for later");
});

test("the command sheet: search under the header, one scroller, rows clear the insets", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	await insets(page, { sab: 34 });
	const sheet = await openSheet(page, composer);
	const field = sheet.getByPlaceholder("Search commands and skills");
	await expect(sheet.getByRole("region", { name: "Commands" })).toBeVisible();
	await expect(sheet.getByRole("region", { name: "Skills" })).toBeAttached();
	const gap = await sheet.evaluate((m) => {
		const head = m.querySelector(".p-sheet-head")!.getBoundingClientRect();
		const bar = m.querySelector(".k-searchbar")!.getBoundingClientRect();
		return bar.top - head.bottom;
	});
	expect(gap).toBeGreaterThanOrEqual(8);
	await expect
		.poll(() =>
			sheet.evaluate(async (m) => {
				const y = () =>
					m.querySelector(".p-sheet-head")!.getBoundingClientRect().y;
				const before = y();
				await new Promise((r) =>
					requestAnimationFrame(() => requestAnimationFrame(r)),
				);
				return y() === before;
			}),
		)
		.toBe(true);
	const fieldTop = (await field.boundingBox())!.y;
	for (const row of await sheet
		.locator(".slash-row")
		.all()
		.then((r) => r.slice(0, 4)))
		expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
	const scrollers = await sheet.evaluate((m) =>
		[...m.querySelectorAll<HTMLElement>("*")]
			.filter((el) => {
				const o = getComputedStyle(el).overflowY;
				return (
					(o === "auto" || o === "scroll") &&
					el.scrollHeight > el.clientHeight + 1
				);
			})
			.map((el) => el.className),
	);
	expect(scrollers).toHaveLength(1);
	expect(scrollers[0]).toContain("p-sheet-body");
	const bottom = await scrollToEnd(sheet);
	expect((await field.boundingBox())!.y).toBe(fieldTop);
	await expect(field).toBeInViewport();
	const vh = await page.evaluate(() => innerHeight);
	expect(bottom).toBeLessThanOrEqual(vh - 34);
});

test("the command sheet: typing expands it and the list clears the keyboard", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const sheet = await openSheet(page, composer);
	const top = (await sheet.locator(".p-sheet-head").boundingBox())!.y;
	await sheet.getByPlaceholder("Search commands and skills").click();
	await expect
		.poll(async () => (await sheet.locator(".p-sheet-head").boundingBox())!.y)
		.toBeLessThan(top);
	await insets(page, { kb: 300 });
	const bottom = await scrollToEnd(sheet);
	const vh = await page.evaluate(() => innerHeight);
	expect(bottom).toBeLessThanOrEqual(vh - 300);
});

test("the command sheet: a keyboard focus rings the row, a press does not", async ({
	page,
	request,
	browserName,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const sheet = await openSheet(page, composer);
	const row = sheet.locator(".slash-row").first();
	const ring = () =>
		row.evaluate((el) => {
			const s = getComputedStyle(el);
			return s.outlineStyle === "none" ? "none" : s.outlineWidth;
		});
	const box = (await row.boundingBox())!;
	await page.mouse.move(box.x + 40, box.y + box.height / 2);
	await page.mouse.down();
	expect(await ring()).toBe("none");
	await page.mouse.move(box.x + 40, 5);
	await page.mouse.up();
	expect(await ring()).toBe("none");
	const field = sheet.getByPlaceholder("Search commands and skills");
	await field.focus();
	expect(await field.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe(
		"none",
	);
	for (let i = 0; i < 4; i++) {
		await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
		if (
			await page.evaluate(() =>
				document.activeElement?.classList.contains("slash-insert"),
			)
		)
			break;
	}
	await expect(sheet.locator(".slash-insert:focus")).toHaveCount(1);
	expect(
		await sheet
			.locator(".slash-row:has(.slash-insert:focus)")
			.evaluate((el) => getComputedStyle(el).outlineWidth),
	).toBe("2px");
});

test("the command sheet: a drag on the scrolled list scrolls, not the sheet; the header drags it", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const sheet = await openSheet(page, composer);
	const top = () =>
		sheet.evaluate(
			(m) =>
				m.shadowRoot!.querySelector(".modal-wrapper")!.getBoundingClientRect()
					.top,
		);
	await expect
		.poll(async () => {
			const a = await top();
			await page.waitForTimeout(100);
			return (await top()) === a;
		})
		.toBe(true);
	const before = await top();
	const row = sheet.locator(".slash-row:not(.is-off)").nth(6);
	await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
	const body = sheet.locator(".p-sheet-body");
	expect(await body.evaluate((b) => b.scrollTop)).toBeGreaterThan(0);
	const box = (await row.boundingBox())!;
	const x = box.x + 60;
	const y = box.y + box.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	for (let i = 1; i <= 10; i++) {
		await page.mouse.move(x, y + 15 * i);
		await page.waitForTimeout(20);
	}
	expect(Math.abs((await top()) - before)).toBeLessThan(2);
	await page.mouse.move(x, 5);
	await page.mouse.up();
	await expect(
		page.getByRole("dialog", { name: "Skills & Commands" }),
	).toBeVisible();
	await expect(composer.locator(".composer-input")).toHaveValue("");
	const head = (await sheet.locator(".p-sheet-head h2").boundingBox())!;
	await page.mouse.move(head.x + 10, head.y + 5);
	await page.mouse.down();
	await page.mouse.move(head.x + 10, page.viewportSize()!.height - 1, {
		steps: 12,
	});
	await page.mouse.up();
	await expect(page.getByTestId("slash-sheet")).toHaveCount(0);
});

test("the mode chip above the composer opens the mode sheet", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=codex@apparish");
	const chip = composer.getByTestId("mode-chip");
	await expect(chip).toHaveText("Default");
	await chip.click();
	await page.getByRole("button", { name: "Plan", exact: true }).click();
	await expect(page.getByText("codex@apparish is in Plan mode")).toBeVisible();
});

test("the agent page's More menu has Mode…", async ({ page, request }) => {
	test.skip(!isPhone(), "phone only");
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
