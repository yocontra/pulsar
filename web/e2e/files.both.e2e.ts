import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	copies,
	expectToast,
	isPhone,
	mockRealtime,
	recordCopies,
	topPage,
	withMockSession,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const ref = (page: Page, name: string) =>
	page
		.locator(".ds-conv")
		.first()
		.getByRole("button", { name, exact: true })
		.last();

const fileView = (page: Page) =>
	isPhone()
		? topPage(page).getByTestId("files-page")
		: page.getByRole("main", { name: "Files" });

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
		const view = fileView(page);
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

	test("leaving a file asks before it drops an unsaved edit", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		const file = `#/file/${encodeURIComponent(id)}?path=README.md`;
		await page.goto("/#/needs");
		// The phone app puts Home under the first page when it starts.
		if (isPhone()) await page.waitForFunction(() => history.state?.depth === 1);
		await page.evaluate((hash) => {
			location.hash = hash;
		}, file);
		const view = fileView(page);
		await view.getByRole("button", { name: "Edit", exact: true }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		const keep = page.getByRole("button", { name: "Keep editing" });
		const discard = page.getByRole("button", { name: "Discard changes" });
		const canClose = () =>
			page.evaluate(() =>
				dispatchEvent(new Event("beforeunload", { cancelable: true })),
			);
		const stay = async () => {
			await keep.click();
			await expect(keep).toHaveCount(0);
			await expect(editor).toHaveValue("my unsaved text");
			await expect(page).toHaveURL(/#\/file\//);
		};
		expect(await canClose()).toBe(true);
		await editor.fill("my unsaved text");
		expect(await canClose()).toBe(false);

		await page.evaluate(() => history.back());
		await stay();
		if (isPhone()) {
			// A swipe would take the page away before the question.
			await editor.tap();
			expect(
				await page
					.locator("ion-nav")
					.first()
					.evaluate(
						(nav) => (nav as unknown as { swipeGesture: boolean }).swipeGesture,
					),
			).toBe(false);
			await topPage(page)
				.getByRole("button", { name: /^Back/ })
				.first()
				.click();
			await stay();
		} else {
			await view.getByRole("button", { name: "package.json" }).first().click();
			await stay();
			await page.getByRole("button", { name: "Agents", exact: true }).click();
			await stay();
		}

		await page.evaluate(() => history.back());
		await discard.click();
		await expect(page).toHaveURL(/#\/needs/);
		await expect(editor).toHaveCount(0);
		await expect(discard).toHaveCount(0);
		expect(await canClose()).toBe(true);
	});

	test("a split pane asks before it drops an unsaved edit", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "split panes are on the desktop only");
		const id = await agentId(request, "fixture=blocks");
		const file = `#/file/${encodeURIComponent(id)}?path=README.md`;
		await page.addInitScript((arg) => {
			localStorage.setItem(
				"pulsar.splits.v1",
				JSON.stringify({
					panes: [
						{
							id: "p1",
							route: {
								view: "page",
								name: "file",
								arg,
								params: { path: "README.md" },
							},
						},
						{ id: "p2", route: { view: "needs" } },
					],
					activeId: "p1",
					layout: "horizontal",
					sizes: [50, 50],
					maximizedId: null,
				}),
			);
		}, id);
		await page.goto(`/${file}`);
		const panes = page.locator("[data-pane-id]");
		await expect(panes).toHaveCount(2);
		const view = panes.first();
		await view.getByRole("button", { name: "Edit", exact: true }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		await editor.fill("my unsaved text");
		const keep = page.getByRole("button", { name: "Keep editing" });

		// The other pane and the layout can be used with no question.
		await panes.nth(1).locator(".d-pane-bar").click();
		await expect(page).toHaveURL(/#\/needs/);
		await page.getByRole("button", { name: "Stacked" }).click();
		await expect(editor).toHaveValue("my unsaved text");
		await expect(keep).toHaveCount(0);

		for (const name of ["Maximize pane", "Close pane"]) {
			await view.getByRole("button", { name, exact: true }).click();
			await keep.click();
			await expect(keep).toHaveCount(0);
			await expect(editor).toHaveValue("my unsaved text");
		}
		await view.getByRole("button", { name: "Close pane", exact: true }).click();
		await page.getByRole("button", { name: "Discard changes" }).click();
		await expect(panes).toHaveCount(0);
		await expect(page).toHaveURL(/#\/needs/);
	});

	test("text typed while a save is on its way stays in the editor", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await withMockSession(page, request);
		await page.evaluate(
			(hash) => {
				location.hash = hash;
			},
			`#/file/${encodeURIComponent(id)}?path=README.md`,
		);
		let answer = () => {};
		const held = new Promise<void>((ok) => {
			answer = ok;
		});
		const writes: string[] = [];
		await page.route("**/files/write", async (route) => {
			writes.push(route.request().postDataJSON().content);
			if (writes.length === 1) await held;
			await route.fulfill({
				json: { ok: true, path: "README.md", hash: `h${writes.length}` },
			});
		});
		const view = fileView(page);
		await view.getByRole("button", { name: "Edit", exact: true }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		await editor.fill("first");
		await editor.press("ControlOrMeta+s");
		await expect.poll(() => writes).toEqual(["first"]);
		await editor.fill("first and more");
		answer();
		await expectToast(page, "Saved README.md");
		await expect(editor).toHaveValue("first and more");
		await expect(view.getByText("Unsaved changes")).toBeVisible();
		await view.getByRole("button", { name: "Save", exact: true }).click();
		await expect(editor).toHaveCount(0);
		expect(writes).toEqual(["first", "first and more"]);
	});

	test("an open image shows the new version when the agent changes it", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=docs%2Fshot.png`);
		const image = fileView(page).getByRole("img", { name: "shot.png" });
		await expect(image).toBeVisible();
		const first = await image.getAttribute("src");
		await expect
			.poll(async () => {
				await mockRealtime(request, { action: "git", id });
				return image.getAttribute("src", { timeout: 1000 });
			})
			.not.toBe(first);
		await expect
			.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
			.toBeGreaterThan(0);
	});

	test("a file opened after Edit on a preview opens for reading", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "the phone opens each file on its own page");
		const id = await agentId(request, "fixture=blocks");
		const open = (path: string) =>
			page.evaluate(
				(hash) => {
					location.hash = hash;
				},
				`#/file/${encodeURIComponent(id)}?path=${encodeURIComponent(path)}`,
			);
		await page.goto("/");
		const view = fileView(page);
		await open("src/auth/refresh.ts");
		const code = view.getByRole("region", {
			name: "File contents: refresh.ts",
		});
		await expect(code).toBeVisible();
		await open("README.md");
		await view.getByRole("button", { name: "Edit", exact: true }).click();
		await expect(view.getByRole("textbox", { name: /^Edit/ })).toBeVisible();
		await open("src/auth/refresh.ts");
		await expect(code).toBeVisible();
	});
});
