import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { apiGet, copies, isPhone, recordCopies, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const ref = (page: Page, name: string) =>
	page
		.locator(".ds-conv")
		.first()
		.getByRole("button", { name, exact: true })
		.last();

test.describe("file viewer", () => {
	test.beforeEach(({ page }) => recordCopies(page));

	test("child worktree, find/jump, refs, folder tree, secret guard, and Open in Changes", async ({
		page,
		request,
	}) => {
		const [phone, authId, blocksId] = [
			isPhone(),
			await agentId(request, "name=apparish-auth"),
			await agentId(request, "fixture=blocks"),
		];
		const child = (
			await apiGet<{ items: { id: string }[] }>(
				request,
				`/api/v1/agents/${encodeURIComponent(authId)}/subagents`,
			)
		).items[0]!;
		const base = `/api/v1/agents/${encodeURIComponent(child.id)}`;
		await page.route(
			(u) => u.pathname === `/api/v1/subagents/${encodeURIComponent(child.id)}`,
			(r) => r.fulfill({ json: { ...child, cwd: "/work/separate-child" } }),
		);
		await page.route(`**${base}/**`, (r) => {
			const p = new URL(r.request().url()).pathname.slice(base.length);
			if (p === "/transcript")
				return r.fulfill({
					json: {
						available: true,
						cursor: null,
						events: [
							{
								id: "cwl",
								ts: Date.now(),
								role: "assistant",
								kind: "text",
								text: "[Child README](file:///work/separate-child/README.md#L2)",
							},
						],
					},
				});
			if (p === "/files/content")
				return r.fulfill({
					json: {
						agent: child.id,
						path: "README.md",
						available: true,
						kind: "text",
						text: "Introduction\nChild worktree contents",
					},
				});
			if (p === "/files/tree")
				return r.fulfill({
					json: {
						agent: child.id,
						path: "",
						available: true,
						entries: [{ name: "README.md", path: "README.md", kind: "file" }],
					},
				});
			return r.continue();
		});
		const chat = `#/s/${encodeURIComponent(child.id)}`;
		await page.goto(`/${chat}`);
		await page
			.getByRole("button", { name: "Child README", exact: true })
			.click();
		await expect(page.locator(".fv-line-position:visible")).toHaveText(
			"Line 2 of 2",
		);
		await page
			.getByRole("button", { name: "Review lines", exact: true })
			.click();
		await page
			.getByRole("button", { name: "Add to chat", exact: true })
			.click();
		await expect(page).toHaveURL((u) => u.hash === chat);
		await expect(page.locator(".composer textarea:visible")).toHaveValue(
			/Child worktree contents/,
		);

		await page.goto(`/#/a/${encodeURIComponent(blocksId)}`);
		await expect(ref(page, "QA report")).toBeVisible({ timeout: 15_000 });
		await ref(page, "QA report").click();
		await expect(page).toHaveURL(
			new RegExp(
				`#/file/${encodeURIComponent(blocksId)}\\?path=out%2Fqa%2Freport\\.html$`,
			),
		);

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
		await view.getByRole("searchbox", { name: "Find in file" }).fill("session");
		await expect(view.getByText(/^1 of \d+ matching lines$/)).toBeVisible();
		await view.getByRole("searchbox", { name: "Find in file" }).press("Escape");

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

	test("Preview asks before it discards an unsaved edit", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=README.md`);
		const view = isPhone()
			? topPage(page).getByTestId("files-page")
			: page.getByRole("main", { name: "Files" });
		await view.getByRole("button", { name: "Edit", exact: true }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		const preview = view.getByRole("tab", { name: "Preview" });
		await editor.fill("my unsaved text");
		await preview.click();
		await page.getByRole("button", { name: "Keep editing" }).click();
		await expect(editor).toHaveValue("my unsaved text");
		await preview.click();
		await page.getByRole("button", { name: "Discard changes" }).click();
		await expect(preview).toHaveAttribute("aria-selected", "true");
		await expect(editor).toHaveCount(0);
	});
});
