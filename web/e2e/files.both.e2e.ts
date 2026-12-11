import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { apiGet, copies, isPhone, recordCopies, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const fileUrl = (id: string, path: string) =>
	new RegExp(
		`#/file/${encodeURIComponent(id)}\\?path=${encodeURIComponent(path).replace(/[.]/g, "\\.")}$`,
	);
const ref = (page: Page, name: string) =>
	page
		.locator(".ds-conv")
		.first()
		.getByRole("button", { name, exact: true })
		.last();

async function expectChildFile(page: Page, archived = false) {
	const parent = await agentId(page.request, "name=apparish-auth");
	const url = (id: string) => `/api/v1/agents/${encodeURIComponent(id)}`;
	const child = (
		await apiGet<{ items: { id: string }[] }>(
			page.request,
			`${url(parent)}/subagents`,
		)
	).items[0]!;
	await page.route(
		(u) => u.pathname === `/api/v1/subagents/${encodeURIComponent(child.id)}`,
		(r) =>
			r.fulfill({
				json: {
					...child,
					cwd: "/work/separate-child",
					...(archived && {
						archived: true,
						state: "done",
						canReadChanges: false,
						canStop: false,
						messaging: { mode: "parent", note: "Read-only." },
					}),
				},
			}),
	);
	await page.route(
		(u) => u.pathname === `${url(child.id)}/transcript`,
		(r) =>
			r.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						{
							id: "child-worktree-link",
							ts: Date.now(),
							role: "assistant",
							kind: "text",
							text: "[Child README](file:///work/separate-child/README.md#L2)",
						},
					],
				},
			}),
	);
	await page.route(
		(u) => u.pathname === `${url(child.id)}/files/content`,
		(r) =>
			r.fulfill({
				json: {
					agent: child.id,
					path: "README.md",
					available: true,
					kind: "text",
					text: "Introduction\nChild worktree contents",
				},
			}),
	);
	await page.route(
		(u) => u.pathname === `${url(child.id)}/files/tree`,
		(r) =>
			r.fulfill({
				json: {
					agent: child.id,
					path: "",
					available: true,
					entries: [{ name: "README.md", path: "README.md", kind: "file" }],
				},
			}),
	);
	const chat = `#/s/${encodeURIComponent(child.id)}`;
	await page.goto(`/${chat}`);
	await page.getByRole("button", { name: "Child README", exact: true }).click();
	await expect(page.locator(".fv-line-position:visible")).toHaveText(
		"Line 2 of 2",
	);
	await page.getByRole("button", { name: "Review lines", exact: true }).click();
	if (archived) {
		await expect(
			page.getByRole("button", { name: "Add to chat", exact: true }),
		).toBeDisabled();
		await page.getByRole("button", { name: "Copy quote" }).click();
		expect(await copies(page)).toContain("README.md:2 (File)");
		await page.getByRole("button", { name: "Close file viewer" }).click();
		return;
	}
	await page.getByRole("button", { name: "Add to chat", exact: true }).click();
	await expect(page).toHaveURL((u) => u.hash === chat);
	await expect(page.locator(".composer textarea:visible")).toHaveValue(
		/Child worktree contents/,
	);
}

test.describe("file viewer", () => {
	test.beforeEach(async ({ page }) => {
		await recordCopies(page);
	});

	test("child and archived child files resolve in their own worktrees", async ({
		page,
	}) => {
		await expectChildFile(page, false);
		await expectChildFile(page, true);
	});

	test("keyboard find, line jump, transcript refs, folder tree, secret guard, and Open in Changes", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const blocksId = await agentId(request, "fixture=blocks");
		await page.goto(`/#/a/${encodeURIComponent(blocksId)}`);
		await expect(ref(page, "QA report")).toBeVisible({ timeout: 15_000 });
		await ref(page, "run log").click();
		await expect(page.getByText("Path copied")).toBeVisible();
		expect(await copies(page)).toContain("/tmp/demo-run.log");
		await ref(page, "QA report").click();
		await expect(page).toHaveURL(fileUrl(blocksId, "out/qa/report.html"));

		await page.goto(
			`/#/file/${encodeURIComponent(blocksId)}?path=src%2Fauth%2Frefresh.ts&line=7`,
		);
		const view = phone
			? topPage(page).getByTestId("files-page")
			: page.getByRole("main", { name: "Files" });
		const code = view
			.getByRole("region", { name: "File contents: refresh.ts" })
			.locator("pre");
		await code.focus();
		await code.press("ArrowDown");
		await expect(view.getByText(/^Line \d+ of \d+$/)).toHaveText(
			"Line 8 of 12",
		);
		await code.press("Control+f");
		const find = view.getByRole("searchbox", { name: "Find in file" });
		await find.fill("session");
		await expect(view.getByText(/^1 of \d+ matching lines$/)).toBeVisible();
		await find.press("Escape");
		await code.press("Control+g");
		const line = view.getByRole("spinbutton", { name: "Line number" });
		await line.fill("4");
		await line.press("Enter");
		await expect(view.getByText(/^Line \d+ of \d+$/)).toHaveText(
			"Line 4 of 12",
		);

		const authId = await agentId(request, "name=apparish-auth");
		await page.goto(`/#/file/${encodeURIComponent(authId)}`);
		if (phone) {
			for (const b of ["src", "auth", "refresh.ts"])
				await topPage(page)
					.getByRole("group", { name: "Files" })
					.getByRole("button", { name: b })
					.click();
			const p = topPage(page);
			await expect(p.locator(".ds-code")).toContainText(
				"const lock = new Mutex();",
			);
			expect(await contrastFailures(page, ".fv-phone .fv-head *")).toEqual([]);
			await p.getByRole("button", { name: "Copy path" }).click();
			expect(await copies(page)).toContain(
				"~/Projects/apparish/src/auth/refresh.ts",
			);
			await p.getByRole("button", { name: "Open in Changes" }).click();
			await expect(page).toHaveURL(
				/#\/changes\/.*\?f=src%2Fauth%2Frefresh\.ts&mode=worktree$/,
			);
		} else {
			const main = page.getByRole("main", { name: "Files" });
			const tree = main.getByRole("list", { name: "Folder tree" });
			await tree.getByRole("button", { name: "docs", exact: true }).click();
			await tree.getByRole("button", { name: "shot.png", exact: true }).click();
			await expect(main.getByRole("img", { name: "shot.png" })).toBeVisible();
			await tree.getByRole("button", { name: "bin", exact: true }).click();
			await tree.getByRole("button", { name: "tool", exact: true }).click();
			await expect(main).toContainText("Binary file (8 B). Not shown.");
			for (const b of ["src", "auth", "refresh.ts"])
				await tree.getByRole("button", { name: b, exact: true }).click();
			expect(await contrastFailures(page, ".fv *")).toEqual([]);
			await main.getByRole("button", { name: "Open in Changes" }).click();
			await expect(
				page
					.getByRole("complementary", { name: "Changes" })
					.locator(".cv-file.current"),
			).toContainText("refresh.ts");
		}

		await page.goto(`/#/file/${encodeURIComponent(authId)}?path=.env.local`);
		const c = phone ? topPage(page) : page.getByRole("main", { name: "Files" });
		await expect(c).toContainText("This file may hold secrets");
		await expect(c).not.toContainText("API_TOKEN");
		await c.getByRole("button", { name: "Show", exact: true }).click();
		await expect(c.locator(".ds-code")).toContainText("API_TOKEN=");
	});
});
