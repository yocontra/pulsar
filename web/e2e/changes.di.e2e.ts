import type { Page } from "@playwright/test";
import { childChangesTest } from "./child-changes.shared.ts";
import { agentId, expect, test } from "./fixtures.ts";
import { isPhone, mockRealtime, restoreMock, topPage } from "./helpers.ts";
import { contrastFailures, expectPointerCursors } from "./ui-audit.ts";

/**
 * Changes panel (desktop) and changes pages (phone) (web/src/changes):
 * dirty worktree, clean worktree, incomplete history, live updates,
 * review progress, placeholders, and line-review quoting.
 */

const panel = (page: Page) =>
	page.getByRole("complementary", { name: "Changes" });

async function openSession(page: Page, id: string) {
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(page.locator(".d-session-head h1")).toBeVisible();
}

childChangesTest();

test.describe("changes", () => {
	test.afterAll(async ({ request }) => {
		await restoreMock(request);
	});

	test("toggle, files, diffs, placeholders and modes", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, "name=apparish-auth");
		await page.route(
			/\/api\/v1\/agents\/[^/]+\/changes\?mode=worktree$/,
			async (route) => {
				const response = await route.fetch();
				const summary = await response.json();
				if (phone) {
					await route.fulfill({
						response,
						json: { ...summary, hasChanges: false },
					});
				} else {
					delete summary.hasChanges;
					await route.fulfill({ response, json: summary });
				}
			},
		);

		if (phone) {
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			const button = page.getByRole("button", { name: "Changes (7)" });
			await expect(button).toBeVisible();
			await expect(button).toBeInViewport({ ratio: 1 });
			await button.click();
			await expect(page).toHaveURL(/#\/changes\//);
			const list = topPage(page);
			await expect(list.locator(".cv-file")).toHaveCount(7);
			await expect(list.locator(".cv-branch")).toContainText("fix-1378");
			expect(await contrastFailures(page, ".cv-phone *")).toEqual([]);

			await list.locator(".cv-file", { hasText: "refresh.ts" }).first().click();
			await expect(page).toHaveURL(/\?f=src%2Fauth%2Frefresh\.ts/);
			const file = topPage(page);
			await expect(file.locator(".ds-diff.unified")).toBeVisible();
			await expect(file.locator(".ds-diff-row.del").first()).toContainText(
				"let refreshing",
			);
			await expect(file.locator(".ds-diff-split, .ds-diff.split")).toHaveCount(
				0,
			);

			await file.getByRole("button", { name: "Back" }).click();
			await expect(page).toHaveURL(/#\/changes\/[^?]+$/);
			await topPage(page)
				.getByRole("radio", { name: "Branch vs base" })
				.click();
			await expect(topPage(page).locator(".cv-file")).toHaveCount(8);
			await topPage(page).getByRole("radio", { name: "Working tree" }).click();
			await expect(topPage(page).locator(".cv-file")).toHaveCount(7);
			return;
		}

		await openSession(page, id);
		await expect(panel(page)).toHaveCount(0);
		const toggle = page.getByRole("button", { name: /^Changes/ });
		await expect(toggle).toContainText("7");
		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-pressed", "true");
		const p = panel(page);
		await expect(p.locator(".cv-file")).toHaveCount(7);
		await expect(p.locator(".cv-branch")).toContainText("fix-1378");
		await expect(p.locator(".cv-file.current")).toContainText("refresh.ts");
		await expect(p.locator(".cv-diff .ds-diff-row.add").first()).toContainText(
			"const lock = new Mutex();",
		);
		await expect(p.locator(".ds-diff-hunk").first()).toContainText("@@ -1,9");

		await p.locator(".cv-file", { hasText: "mutex.ts" }).click();
		await expect(p.locator(".cv-notes")).toContainText(
			"Renamed from src/util/lock.ts",
		);
		await p.locator(".cv-file", { hasText: "logo.png" }).click();
		await expect(p.locator(".cv-placeholder")).toContainText("Binary file");
		await p.locator(".cv-file", { hasText: "recording.json" }).click();
		await expect(p.locator(".cv-placeholder")).toContainText("over 512 KB");

		await p.locator(".cv-file.current").focus();
		await page.keyboard.press("BracketLeft");
		await expect(p.locator(".cv-file.current")).toContainText("logo.png");
		await page.keyboard.press("BracketRight");
		await expect(p.locator(".cv-file.current")).toContainText("recording.json");
		await p.getByRole("button", { name: "Previous file" }).click();
		await expect(p.locator(".cv-file.current")).toContainText("logo.png");

		await p.getByRole("radio", { name: /Branch vs base/ }).click();
		await expect(p.locator(".cv-file")).toHaveCount(8);
		await expect(
			p.locator(".cv-file", { hasText: "CHANGELOG.md" }),
		).toBeVisible();
		await p.getByRole("radio", { name: "Working tree" }).click();
		await expect(p.locator(".cv-file")).toHaveCount(7);

		await p.getByRole("button", { name: "Expand all" }).click();
		await expect(p.locator(".cv-section")).toHaveCount(7);
		await expect(
			p
				.locator(
					'.cv-section[data-path="test/refresh.test.ts"] .ds-diff-row.add',
				)
				.first(),
		).toBeVisible();
		await p.getByRole("button", { name: "Collapse" }).click();
		await expect(p.locator(".cv-section")).toHaveCount(0);

		await expectPointerCursors(page, "changes panel");
		expect(await contrastFailures(page, ".cv-panel *")).toEqual([]);

		await p.getByRole("button", { name: "Close changes" }).click();
		await expect(panel(page)).toHaveCount(0);
		await page.reload();
		await expect(page.locator(".d-session-head h1")).toBeVisible();
		await expect(panel(page)).toHaveCount(0);
	});

	test("the keyboard shortcut toggles it, and the choice persists", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=apparish-auth");
		await openSession(page, id);
		await expect(page.getByRole("button", { name: /^Changes/ })).toBeVisible();
		await page.keyboard.press("ControlOrMeta+Backslash");
		await expect(panel(page)).toBeVisible();
		await page.reload();
		await expect(panel(page)).toBeVisible();
		await page.keyboard.press("ControlOrMeta+Backslash");
		await expect(panel(page)).toHaveCount(0);
	});

	test("clean and non-Git sessions hide the controls and automatic panel", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.addInitScript(() =>
			localStorage.setItem("pulsar.changes.open", "1"),
		);
		for (const name of ["codex@apparish", "omp@apparish"]) {
			const id = await agentId(request, `name=${name}`);
			const read = page.waitForResponse((response) =>
				response
					.url()
					.includes(`/agents/${encodeURIComponent(id)}/changes?mode=worktree`),
			);
			await openSession(page, id);
			await read;
			await expect(page.getByRole("button", { name: /^Changes/ })).toHaveCount(
				0,
			);
			await expect(panel(page)).toHaveCount(0);
			await page.keyboard.press("ControlOrMeta+Backslash");
			expect(
				await page.evaluate(() => localStorage.getItem("pulsar.changes.open")),
			).toBe("1");
		}
	});

	for (const hasChanges of [false, true]) {
		test(`a clean worktree ${hasChanges ? "with" : "without"} diff history`, async ({
			page,
			request,
		}) => {
			test.skip(!isPhone(), "phone only");
			const id = await agentId(request, "name=codex@apparish");
			const match = /\/api\/v1\/agents\/[^/]+\/changes\?mode=worktree$/;
			await page.route(match, async (route) => {
				const response = await route.fetch();
				await route.fulfill({
					response,
					json: { ...(await response.json()), hasChanges },
				});
			});
			const read = page.waitForResponse((response) =>
				match.test(response.url()),
			);
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await read;
			await expect(topPage(page).locator(".composer-input")).toBeVisible();
			const button = page.getByRole("button", { name: /^Changes/ });
			if (hasChanges) {
				await expect(button).toHaveAccessibleName("Changes");
				await button.click();
				await expect(topPage(page).locator(".cv-empty")).toContainText(
					"No changes in",
				);
			} else {
				await expect(button).toHaveCount(0);
			}
		});
	}

	test("incomplete history allows manual Changes access without auto-opening", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, "name=codex@apparish");
		if (!phone)
			await page.addInitScript(() =>
				localStorage.setItem("pulsar.changes.open", "1"),
			);
		await page.route(
			/\/api\/v1\/agents\/[^/]+\/changes\?mode=worktree$/,
			async (route) => {
				const response = await route.fetch();
				await route.fulfill({
					response,
					json: {
						...(await response.json()),
						hasChanges: false,
						changesHistoryIncomplete: true,
					},
				});
			},
		);
		if (phone) {
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await page.getByRole("button", { name: "Changes", exact: true }).click();
			await expect(topPage(page).locator(".cv-empty")).toContainText(
				"No changes in",
			);
			return;
		}
		await openSession(page, id);
		const toggle = page.getByRole("button", { name: "Changes", exact: true });
		await expect(toggle).toHaveAttribute("aria-pressed", "false");
		await expect(panel(page)).toHaveCount(0);
		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-pressed", "true");
		await expect(panel(page)).toContainText("No changes in");
		await page.keyboard.press("ControlOrMeta+Backslash");
		await expect(panel(page)).toHaveCount(0);
		await page.keyboard.press("ControlOrMeta+Backslash");
		await expect(panel(page)).toBeVisible();
		await page.reload();
		await expect(toggle).toHaveAttribute("aria-pressed", "false");
		await expect(panel(page)).toHaveCount(0);
	});

	test("polling reveals Changes when a clean session gains its first edit", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=codex@apparish");
		await page.clock.install();
		const peek = page.waitForResponse((response) =>
			response
				.url()
				.includes(`/agents/${encodeURIComponent(id)}/changes?mode=worktree`),
		);
		await openSession(page, id);
		await peek;
		const toggle = page.getByRole("button", { name: /^Changes/ });
		await expect(toggle).toHaveCount(0);
		try {
			await mockRealtime(request, {
				action: "changes",
				id,
				path: "src/first-edit.ts",
				line: "first edit",
			});
			await page.clock.fastForward(16_000);
			await expect(toggle).toContainText("1");
			await toggle.click();
			await expect(panel(page).locator(".cv-file")).toContainText(
				"first-edit.ts",
			);
		} finally {
			await restoreMock(request);
		}
	});

	test("updates live without losing the reader's place", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.addInitScript(() =>
			localStorage.setItem("pulsar.changes.open", "1"),
		);
		const id = await agentId(request, "name=apparish-auth");
		await openSession(page, id);
		const p = panel(page);
		await expect(p.locator(".cv-diff .ds-diff-row").first()).toBeVisible();
		await page.waitForTimeout(800);
		const body = p.locator(".cv-body");
		const at = await body.evaluate((el) => {
			el.scrollTop = el.scrollHeight;
			return el.scrollTop;
		});
		const line = `live edit ${Date.now().toString(36)}`;
		await mockRealtime(request, {
			action: "changes",
			id,
			path: "src/auth/refresh.ts",
			line,
		});
		await expect(p.locator(".cv-diff .ds-diff-row.add").last()).toContainText(
			line,
			{ timeout: 2000 },
		);
		expect(await body.evaluate((el) => el.scrollTop)).toBe(at);
		await expect(page.getByRole("button", { name: /^Changes/ })).toContainText(
			"7",
		);
		await mockRealtime(request, {
			action: "changes",
			id,
			path: "src/new.ts",
			line,
		});
		await expect(p.locator(".cv-file", { hasText: "new.ts" })).toBeVisible({
			timeout: 2000,
		});
	});

	test("#/changes/<id>?f= opens the panel on that file", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`/#/changes/${encodeURIComponent(id)}?f=NOTES.md`);
		const p = panel(page);
		await expect(p.locator(".cv-file.current")).toContainText("NOTES.md", {
			timeout: 15_000,
		});
		await expect(p.locator(".cv-diff .ds-diff-row.add").first()).toContainText(
			"# fix-1378",
		);
	});

	test("a wide window opens it on its own, side by side", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await page.setViewportSize({ width: 2200, height: 1000 });
		const id = await agentId(request, "name=apparish-auth");
		await openSession(page, id);
		const p = panel(page);
		await expect(p).toBeVisible();
		const handle = page.getByRole("separator", {
			name: "Resize changes panel",
		});
		await handle.focus();
		await page.keyboard.press("Home");
		await p.locator(".cv-file", { hasText: "refresh.ts" }).first().click();
		await expect(p.locator(".cv-diff.split")).toBeVisible();
	});

	test("a shared comparison preserves review progress until the file changes", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		const id = await agentId(request, "name=apparish-auth");
		const path = "src/auth/refresh.ts";
		const base = `/#/changes/${encodeURIComponent(id)}?mode=base`;
		await page.goto(base);
		await expect(
			topPage(page).getByRole("radio", { name: "Branch vs base" }),
		).toBeChecked();
		await topPage(page)
			.locator(".cv-file", { hasText: "refresh.ts" })
			.first()
			.click();
		const file = topPage(page);
		await file.getByRole("button", { name: "Mark reviewed" }).click();
		await page.reload();
		await expect(
			file.getByRole("button", { name: "Reviewed", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await file.getByRole("button", { name: "Next unreviewed file" }).click();
		await expect(page).not.toHaveURL(/f=src%2Fauth%2Frefresh/);
		await page.route(/\/changes\?mode=base$/, async (route) => {
			const res = await route.fetch();
			const value = await res.json();
			for (const item of value.files)
				if (item.path === path) item.key += ".revised";
			await route.fulfill({ response: res, json: value });
		});
		await page.goto(`${base}&f=${encodeURIComponent(path)}`);
		await page.reload();
		await expect(
			file.getByRole("button", { name: "Mark reviewed" }),
		).toBeVisible();
	});

	test("a file page says so when the changes can't be read", async ({
		page,
		request,
		errors,
	}) => {
		test.skip(!isPhone(), "phone only");
		const id = await agentId(request, "name=apparish-auth");
		await page.route(/\/api\/v1\/agents\/[^/]+\/changes(\?|$)/, (r) =>
			r.fulfill({ status: 500, body: "{}" }),
		);
		await page.goto(
			`/#/changes/${encodeURIComponent(id)}?f=${encodeURIComponent("src/auth/refresh.ts")}`,
		);
		await expect(topPage(page).getByRole("alert")).toContainText(
			"Couldn't read this agent's changes.",
		);
		await expect(topPage(page).locator(".cv-loading")).toHaveCount(0);
		errors.splice(
			0,
			errors.length,
			...errors.filter((e) => !/status of 500/.test(e)),
		);
	});

	test("binary and too-large files, and an agent with no repo", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(
			`/#/changes/${encodeURIComponent(id)}?f=${encodeURIComponent("assets/logo.png")}`,
		);
		await expect(topPage(page).locator(".cv-placeholder")).toContainText(
			"Binary file",
		);
		await page.goto(
			`/#/changes/${encodeURIComponent(id)}?f=${encodeURIComponent("fixtures/recording.json")}`,
		);
		await expect(topPage(page).locator(".cv-placeholder")).toContainText(
			"over 512 KB",
		);
		const omp = await agentId(request, "name=omp@apparish");
		await page.goto(`/#/changes/${encodeURIComponent(omp)}`);
		await expect(topPage(page).locator(".cv-empty")).toContainText(
			"isn't in a git repository",
		);
	});
});

test("quote a renamed diff range in the existing agent draft", async ({
	page,
}) => {
	const id = await agentId(page.request, "name=apparish-auth");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const input = page
		.getByRole("textbox", { name: "Message", exact: true })
		.last();
	await input.fill("Please review");
	await page
		.getByRole("button", { name: /^Changes/ })
		.first()
		.click();
	await page.locator(".cv-file").filter({ hasText: "mutex.ts" }).last().click();
	await page
		.getByRole("button", { name: "Review old line 1", exact: true })
		.last()
		.click();
	const form = page.getByRole("form", { name: "Review lines" }).last();
	await form.getByRole("spinbutton", { name: "Last review line" }).fill("2");
	await page.evaluate(() =>
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: async (quote: string) =>
					sessionStorage.setItem("test.copiedReview", quote),
			},
		}),
	);
	await form.getByRole("button", { name: "Copy quote" }).click();
	expect(
		await page.evaluate(() => sessionStorage.getItem("test.copiedReview")),
	).toContain("src/util/lock.ts:1-2 (working tree, before)");
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(input).toHaveValue(
		/Please review\n\nsrc\/util\/lock\.ts:1-2 \(working tree, before\)\n\n {4}export class Lock \{\n {4}\s*private tail/,
	);
	if (isPhone()) await expect(page).toHaveURL(/#\/a\//);
	await expect(
		page.getByRole("button", { name: /^(?:Send|Queue message)$/ }).last(),
	).toBeEnabled();
});

test("quote source lines from a directly opened file", async ({ page }) => {
	const id = await agentId(page.request, "name=omp@apparish");
	await page.goto(
		`/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts&line=7`,
	);
	await page
		.getByRole("button", { name: "Review lines", exact: true })
		.last()
		.click();
	const form = page.getByRole("form", { name: "Review lines" }).last();
	await expect(form.getByLabel("First review line")).toHaveValue("7");
	await form.getByLabel("Last review line").fill("8");
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }).last(),
	).toHaveValue(
		/src\/auth\/refresh.ts:7-8 \(File\)\n\n {4}export async function refresh/,
	);
	const other = await agentId(page.request, "name=apparish-auth");
	await page.goto(
		`/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts&line=7`,
	);
	await page
		.getByRole("button", { name: "Review lines", exact: true })
		.last()
		.click();
	await form.getByRole("button", { name: "Choose another chat" }).click();
	await form
		.getByRole("combobox", { name: "Destination chat" })
		.selectOption(other);
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(other)}$`));
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }).last(),
	).toHaveValue(/^From .+\nsrc\/auth\/refresh\.ts:7 \(File\)/);
});

test("quote a workspace file in the subagent that opened it", async ({
	page,
}) => {
	const parent = await agentId(page.request, "name=apparish-auth");
	const child = `${parent}/sub:a2fix`;
	await page.goto(`/#/s/${encodeURIComponent(child)}`);
	const chat = page.locator("[data-subagent-page]").last();
	const input = chat.getByRole("textbox", { name: "Message", exact: true });
	await input.fill("Child review");
	await chat.getByRole("button", { name: "session interface" }).click();
	await expect(page).toHaveURL(/#\/file\//);
	await page.reload();
	await page
		.getByRole("button", { name: "Review lines", exact: true })
		.last()
		.click();
	await page.getByRole("button", { name: "Add to chat" }).last().click();
	await expect(page).toHaveURL(/#\/s\//);
	await expect(input).toHaveValue(
		/Child review\n\nsrc\/auth\/session.ts:1 \(File\)/,
	);
	await expect(chat.locator("[data-messaging]")).toHaveAttribute(
		"data-messaging",
		"parent",
	);
});
