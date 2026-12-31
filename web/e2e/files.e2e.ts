import {
	agentId,
	describe,
	expect,
	localhostBase,
	proveInSheet,
	test,
} from "./fixtures.ts";
import {
	allow409,
	apiGet,
	copies,
	expectToast,
	isPhone,
	mockPost,
	mockRealtime,
	recordCopies,
	restoreMock,
	setupPlatformPasskey,
	topPage,
	withMockSession,
} from "./helpers.ts";

describe("file viewer & editor", () => {
	test.beforeEach(({ browser }) => recordCopies(browser));
	test.afterEach(({ request }) => restoreMock(request));

	test("child worktree, find/jump, refs, folder tree, secret guard, and Open in Changes", async ({
		browser,
		screen,
		request,
	}) => {
		const [authId, blocksId] = [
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
		await browser.route(
			`**/api/v1/subagents/${encodeURIComponent(child.id)}`,
			(r) => r.fulfill({ json: { ...child, cwd: "/work/separate-child" } }),
		);
		await browser.route(`**${base}/**`, (r) => {
			const p = new URL(r.request.url).pathname.slice(base.length);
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
		await browser.goto(`/${chat}`);
		await screen.getByRole("button", { name: "Child README" }).click();
		await expect(browser.locator(".fv-line-position").last()).toHaveText(
			"Line 2 of 2",
		);
		await screen.getByRole("button", { name: "Review lines" }).click();
		await screen.getByRole("button", { name: "Add to chat" }).click();
		await expect.poll(async () => new URL(await browser.url()).hash).toBe(chat);
		await expect(browser.locator(".composer textarea").last()).toHaveValue(
			/Child worktree contents/,
		);

		await browser.goto(`/#/a/${encodeURIComponent(blocksId)}`);
		const qaRef = browser
			.locator(".ds-conv")
			.first()
			.getByRole("button", { name: "QA report" })
			.last();
		await expect(qaRef).toBeVisible({ timeout: 15_000 });
		await qaRef.click();
		await expect(browser).toHaveURL(
			new RegExp(
				`#/file/${encodeURIComponent(blocksId)}\\?path=out%2Fqa%2Freport\\.html$`,
			),
		);

		await browser.goto(
			`/#/file/${encodeURIComponent(blocksId)}?path=src%2Fauth%2Frefresh.ts&line=7`,
		);
		const view = screen.getByRole("main", { name: "Files" });
		const code = browser
			.locator(
				'main[aria-label="Files"] [aria-label="File contents: refresh.ts"] pre',
			)
			.first();
		await code.focus();
		await code.press("ArrowDown");
		await expect(view.getByText(/^Line \d+ of \d+$/)).toHaveText(
			"Line 8 of 12",
		);
		await code.press("Control+f");
		await view.getByRole("searchbox", { name: "Find in file" }).fill("session");
		await expect(view.getByText(/^1 of \d+ matching lines$/)).toBeVisible();
		await view.getByRole("searchbox", { name: "Find in file" }).press("Escape");

		await browser.goto(`/#/file/${encodeURIComponent(authId)}`);
		const tree = view.getByRole("list", { name: "Folder tree" });
		await tree.getByRole("button", { name: "docs" }).click();
		await tree.getByRole("button", { name: "shot.png" }).click();
		await expect(view.getByRole("img", { name: "shot.png" })).toBeVisible();
		for (const b of ["src", "auth", "refresh.ts"])
			await tree.getByRole("button", { name: b }).click();
		await view.getByRole("button", { name: "Open in Changes" }).click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-file.current'),
		).toContainText("refresh.ts");

		await browser.goto(`/#/file/${encodeURIComponent(authId)}?path=.env.local`);
		await expect(view).toContainText("This file may hold secrets");
		await expect(view).not.toContainText("API_TOKEN");
		await view.getByRole("button", { name: "Show" }).click();
		await expect(
			browser.locator('main[aria-label="Files"] .ds-code'),
		).toContainText("API_TOKEN=");
		void copies;
	});

	test("Preview asks before it discards an unsaved edit", async ({
		browser,
		screen,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await browser.goto(`/#/file/${encodeURIComponent(id)}?path=README.md`);
		const view = screen.getByRole("main", { name: "Files" });
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		const preview = view.getByRole("tab", { name: "Preview" });
		await editor.fill("my unsaved text");
		await preview.click();
		await screen.getByRole("button", { name: "Keep editing" }).click();
		await expect(editor).toHaveValue("my unsaved text");
		await preview.click();
		await screen.getByRole("button", { name: "Discard changes" }).click();
		await expect(preview).toHaveAttribute("aria-selected", "true");
		await expect(editor).toHaveCount(0);
	});

	test("leaving a file asks before it drops an unsaved edit", async ({
		browser,
		screen,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		const file = `#/file/${encodeURIComponent(id)}?path=README.md`;
		await browser.goto("/#/needs");
		const phone = await isPhone(browser);
		if (phone) {
			await expect
				.poll(() => browser.evaluate<boolean>(() => history.state?.depth === 1))
				.toBe(true);
		}
		await browser.evaluate((hash) => {
			location.hash = hash;
			return null;
		}, file);
		const view = screen.getByRole("main", { name: "Files" });
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		const keep = screen.getByRole("button", { name: "Keep editing" });
		const discard = screen.getByRole("button", { name: "Discard changes" });
		const canClose = () =>
			browser.evaluate<boolean>(() =>
				dispatchEvent(new Event("beforeunload", { cancelable: true })),
			);
		const stay = async () => {
			await keep.click();
			await expect(keep).toHaveCount(0);
			await expect(editor).toHaveValue("my unsaved text");
			await expect(browser).toHaveURL(/#\/file\//);
		};
		expect(await canClose()).toBe(true);
		await editor.fill("my unsaved text");
		expect(await canClose()).toBe(false);

		await browser.evaluate(() => {
			history.back();
			return null;
		});
		await stay();
		if (phone) {
			await editor.tap();
			expect(
				await browser.evaluate<boolean>(() => {
					const nav = document.querySelector("ion-nav") as
						| (Element & { swipeGesture: boolean })
						| null;
					return Boolean(nav?.swipeGesture);
				}),
			).toBe(false);
			await topPage(browser)
				.getByRole("button", { name: /^Back/ })
				.first()
				.click();
			await stay();
		} else {
			await view.getByRole("button", { name: "package.json" }).first().click();
			await stay();
			await screen.getByRole("button", { name: "Agents" }).click();
			await stay();
		}

		await browser.evaluate(() => {
			history.back();
			return null;
		});
		await discard.click();
		await expect(browser).toHaveURL(/#\/needs/);
		await expect(editor).toHaveCount(0);
		await expect(discard).toHaveCount(0);
		expect(await canClose()).toBe(true);
	});

	test("a split pane asks before it drops an unsaved edit", async ({
		browser,
		screen,
		request,
	}) => {
		await browser.goto("/");
		test.skip(await isPhone(browser), "split panes are on the desktop only");
		const id = await agentId(request, "fixture=blocks");
		const file = `#/file/${encodeURIComponent(id)}?path=README.md`;
		const saved = JSON.stringify({
			panes: [
				{
					id: "p1",
					route: {
						view: "page",
						name: "file",
						arg: id,
						params: { path: "README.md" },
					},
				},
				{ id: "p2", route: { view: "needs" } },
			],
			activeId: "p1",
			layout: "horizontal",
			sizes: [50, 50],
			maximizedId: null,
		});
		await browser.evaluate((value) => {
			localStorage.setItem("pulsar.splits.v1", value);
			location.hash = "";
			return null;
		}, saved);
		await browser.evaluate((hash) => {
			location.hash = hash;
			return null;
		}, file);
		await browser.reload();
		const panes = browser.locator("[data-pane-id]");
		await expect(panes).toHaveCount(2);
		const view = panes.first();
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		await editor.fill("my unsaved text");
		const keep = screen.getByRole("button", { name: "Keep editing" });

		await browser.locator("[data-pane-id] .d-pane-bar").nth(1).click();
		await expect(browser).toHaveURL(/#\/needs/);
		await screen.getByRole("button", { name: "Stacked" }).click();
		await expect(editor).toHaveValue("my unsaved text");
		await expect(keep).toHaveCount(0);

		for (const name of ["Maximize pane", "Close pane"]) {
			await view.getByRole("button", { name }).click();
			await keep.click();
			await expect(keep).toHaveCount(0);
			await expect(editor).toHaveValue("my unsaved text");
		}
		await view.getByRole("button", { name: "Close pane" }).click();
		await screen.getByRole("button", { name: "Discard changes" }).click();
		await expect(panes).toHaveCount(0);
		await expect(browser).toHaveURL(/#\/needs/);
	});

	test("text typed while a save is on its way stays in the editor", async ({
		browser,
		screen,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await withMockSession(browser, request);
		await browser.evaluate(
			(hash) => {
				location.hash = hash;
				return null;
			},
			`#/file/${encodeURIComponent(id)}?path=README.md`,
		);
		const held = Promise.withResolvers<void>();
		const writes: string[] = [];
		await browser.route("**/files/write", async (route) => {
			writes.push(JSON.parse(route.request.postData ?? "{}").content);
			if (writes.length === 1) await held.promise;
			await route.fulfill({
				json: { ok: true, path: "README.md", hash: `h${writes.length}` },
			});
		});
		const view = screen.getByRole("main", { name: "Files" });
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: /^Edit/ });
		await editor.fill("first");
		await editor.press("ControlOrMeta+s");
		await expect.poll(() => writes).toEqual(["first"]);
		await editor.fill("first and more");
		held.resolve();
		await expectToast(browser, "Saved README.md");
		await expect(editor).toHaveValue("first and more");
		await expect(view.getByText("Unsaved changes")).toBeVisible();
		await view.getByRole("button", { name: "Save" }).click();
		await expect(editor).toHaveCount(0);
		expect(writes).toEqual(["first", "first and more"]);
	});

	test("edits file in-app and resolves 409 conflict guard", async ({
		browser,
		screen,
		request,
		app,
		errors,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await setupPlatformPasskey(browser, request, app.baseUrl);
		await browser.goto(
			`${localhostBase(app.baseUrl)}/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts`,
		);
		const view = screen.getByRole("main", { name: "Files" });
		await view.getByRole("button", { name: "Edit" }).click();
		const editor = view.getByRole("textbox", { name: "Edit refresh.ts" });
		await editor.fill("// edited\nexport const version = 2;\n");
		await view.getByRole("button", { name: "Save" }).click();
		await proveInSheet(screen);
		await expect(
			browser.locator('main[aria-label="Files"] .ds-code'),
		).toContainText("export const version = 2;");

		await mockPost(request, "file-edit", {
			agent: id,
			path: "src/auth/refresh.ts",
			content: "// external\nexport const version = 99;\n",
		});
		await view.getByRole("button", { name: "Edit" }).click();
		await editor.fill("// overwrite\nexport const version = 3;\n");
		await view.getByRole("button", { name: "Save" }).click();
		await expect(
			view.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		allow409(errors);
		await view.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(
			browser.locator('main[aria-label="Files"] .ds-code'),
		).toContainText("export const version = 3;");
	});

	test("an open image shows the new version when the agent changes it", async ({
		browser,
		screen,
		request,
	}) => {
		const id = await agentId(request, "fixture=blocks");
		await browser.goto(
			`/#/file/${encodeURIComponent(id)}?path=docs%2Fshot.png`,
		);
		const image = screen
			.getByRole("main", { name: "Files" })
			.getByRole("img", { name: "shot.png" });
		await expect(image).toBeVisible();
		const first = await image.getAttribute("src");
		await expect
			.poll(async () => {
				await mockRealtime(request, { action: "git", id });
				return image.getAttribute("src");
			})
			.not.toBe(first);
		await expect
			.poll(() =>
				browser.evaluate<number>(() => {
					const img = document.querySelector<HTMLImageElement>(
						'main[aria-label="Files"] img[alt="shot.png"]',
					);
					return img?.naturalWidth ?? 0;
				}),
			)
			.toBeGreaterThan(0);
	});

	test("a file opened after Edit on a preview opens for reading", async ({
		browser,
		screen,
		request,
	}) => {
		await browser.goto("/");
		test.skip(
			await isPhone(browser),
			"the phone opens each file on its own page",
		);
		const id = await agentId(request, "fixture=blocks");
		const open = (path: string) =>
			browser.evaluate(
				(hash) => {
					location.hash = hash;
					return null;
				},
				`#/file/${encodeURIComponent(id)}?path=${encodeURIComponent(path)}`,
			);
		const view = screen.getByRole("main", { name: "Files" });
		await open("src/auth/refresh.ts");
		const code = view.getByRole("region", {
			name: "File contents: refresh.ts",
		});
		await expect(code).toBeVisible();
		await open("README.md");
		await view.getByRole("button", { name: "Edit" }).click();
		await expect(view.getByRole("textbox", { name: /^Edit/ })).toBeVisible();
		await open("src/auth/refresh.ts");
		await expect(code).toBeVisible();
	});
});
