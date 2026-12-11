import type { Page } from "@playwright/test";
import { childChangesTest } from "./child-changes.shared.ts";
import { agentId, expect, test } from "./fixtures.ts";
import { isPhone, restoreMock, topPage } from "./helpers.ts";
import { contrastFailures, expectPointerCursors } from "./ui-audit.ts";

const panel = (page: Page) =>
	page.getByRole("complementary", { name: "Changes" });
const openSession = async (page: Page, id: string) => {
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(page.locator(".d-session-head h1")).toBeVisible();
};

childChangesTest();

test.describe("changes", () => {
	test.afterAll(async ({ request }) => {
		await restoreMock(request);
	});

	test("toggle, files, diffs, placeholders, modes, and review progress", async ({
		page,
		request,
		errors,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, "name=apparish-auth");
		await page.route(
			/\/api\/v1\/agents\/[^/]+\/changes\?mode=worktree$/,
			async (route) => {
				const res = await route.fetch();
				const s = await res.json();
				await route.fulfill({
					res,
					json: phone
						? { ...s, hasChanges: false }
						: (() => {
								delete s.hasChanges;
								return s;
							})(),
				} as never);
			},
		);

		if (phone) {
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await page.getByRole("button", { name: "Changes (7)" }).click();
			await expect(topPage(page).locator(".cv-file")).toHaveCount(7);
			expect(await contrastFailures(page, ".cv-phone *")).toEqual([]);
			await topPage(page)
				.locator(".cv-file", { hasText: "refresh.ts" })
				.first()
				.click();
			await expect(
				topPage(page).locator(".ds-diff-row.del").first(),
			).toContainText("let refreshing");
			await topPage(page).getByRole("button", { name: "Back" }).click();
			await topPage(page)
				.getByRole("radio", { name: "Branch vs base" })
				.click();
			await expect(topPage(page).locator(".cv-file")).toHaveCount(8);
			await topPage(page)
				.locator(".cv-file", { hasText: "refresh.ts" })
				.first()
				.click();
			await topPage(page)
				.getByRole("button", { name: "Mark reviewed" })
				.click();
			await page.reload();
			await expect(
				topPage(page).getByRole("button", { name: "Reviewed", exact: true }),
			).toHaveAttribute("aria-pressed", "true");
			await page.goto(
				`/#/changes/${encodeURIComponent(id)}?f=${encodeURIComponent("assets/logo.png")}`,
			);
			await expect(topPage(page).locator(".cv-placeholder")).toContainText(
				"Binary file",
			);
			await page.goto(
				`/#/changes/${encodeURIComponent(await agentId(request, "name=omp@apparish"))}`,
			);
			await expect(topPage(page).locator(".cv-empty")).toContainText(
				"isn't in a git repository",
			);
			await page.route(/\/api\/v1\/agents\/[^/]+\/changes(\?|$)/, (r) =>
				r.fulfill({ status: 500, body: "{}" }),
			);
			await page.goto(
				`/#/changes/${encodeURIComponent(id)}?f=${encodeURIComponent("src/auth/refresh.ts")}`,
			);
			await expect(topPage(page).getByRole("alert")).toContainText(
				"Couldn't read this agent's changes.",
			);
			errors.splice(
				0,
				errors.length,
				...errors.filter((e) => !/status of 500/.test(e)),
			);
			return;
		}

		await openSession(page, id);
		await page.keyboard.press("ControlOrMeta+Backslash");
		const p = panel(page);
		await expect(p.locator(".cv-file")).toHaveCount(7);
		await expect(p.locator(".cv-diff .ds-diff-row.add").first()).toContainText(
			"const lock = new Mutex();",
		);
		await p.locator(".cv-file", { hasText: "mutex.ts" }).click();
		await expect(p.locator(".cv-notes")).toContainText(
			"Renamed from src/util/lock.ts",
		);
		await p.locator(".cv-file", { hasText: "logo.png" }).click();
		await expect(p.locator(".cv-placeholder")).toContainText("Binary file");
		await p.locator(".cv-file", { hasText: "recording.json" }).click();
		await expect(p.locator(".cv-placeholder")).toContainText("over 512 KB");
		await p.getByRole("radio", { name: /Branch vs base/ }).click();
		await expect(p.locator(".cv-file")).toHaveCount(8);
		await p.getByRole("radio", { name: "Working tree" }).click();
		await p.getByRole("button", { name: "Expand all" }).click();
		await expect(p.locator(".cv-section")).toHaveCount(7);
		await p.getByRole("button", { name: "Collapse" }).click();
		await expectPointerCursors(page, "changes panel");
		expect(await contrastFailures(page, ".cv-panel *")).toEqual([]);
		await p.getByRole("button", { name: "Close changes" }).click();
		await expect(panel(page)).toHaveCount(0);

		for (const name of ["codex@apparish", "omp@apparish"]) {
			await openSession(page, await agentId(request, `name=${name}`));
			await expect(page.getByRole("button", { name: /^Changes/ })).toHaveCount(
				0,
			);
		}
		await page.setViewportSize({ width: 2200, height: 1000 });
		await page.goto(`/#/changes/${encodeURIComponent(id)}?f=NOTES.md`);
		await expect(p.locator(".cv-file.current")).toContainText("NOTES.md", {
			timeout: 15_000,
		});
		await p.locator(".cv-file", { hasText: "refresh.ts" }).first().click();
		await expect(p.locator(".cv-diff.split")).toBeVisible();
	});
});

test("quote diff range, directly opened file, and subagent workspace file", async ({
	page,
}) => {
	const auth = await agentId(page.request, "name=apparish-auth");
	await page.goto(`/#/a/${encodeURIComponent(auth)}`);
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
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(input).toHaveValue(
		/Please review\n\nsrc\/util\/lock\.ts:1-2 \(working tree, before\)/,
	);

	const omp = await agentId(page.request, "name=omp@apparish");
	await page.goto(
		`/#/file/${encodeURIComponent(omp)}?path=src%2Fauth%2Frefresh.ts&line=7`,
	);
	await page
		.getByRole("button", { name: "Review lines", exact: true })
		.last()
		.click();
	await form.getByRole("button", { name: "Choose another chat" }).click();
	await form
		.getByRole("combobox", { name: "Destination chat" })
		.selectOption(auth);
	await form.getByRole("button", { name: "Add to chat" }).click();
	await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(auth)}$`));
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }).last(),
	).toHaveValue(/^Please review[\s\S]*src\/auth\/refresh\.ts:7 \(File\)/);

	await page.goto(`/#/s/${encodeURIComponent(`${auth}/sub:a2fix`)}`);
	const chat = page.locator("[data-subagent-page]").last();
	await chat.getByRole("button", { name: "session interface" }).click();
	await page
		.getByRole("button", { name: "Review lines", exact: true })
		.last()
		.click();
	await page.getByRole("button", { name: "Add to chat" }).last().click();
	await expect(
		chat.getByRole("textbox", { name: "Message", exact: true }),
	).toHaveValue(/src\/auth\/session\.ts:1 \(File\)/);
});
