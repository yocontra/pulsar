import type { Locator, Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { apiGet, copies, isPhone, recordCopies, topPage } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

/**
 * The file viewer (web/src/features/files) and the file references that
 * open it (web/src/session/file-ref.tsx).
 */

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

async function openGallery(page: Page) {
	const id = await agentId(page.request, "fixture=blocks");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(ref(page, "QA report")).toBeVisible({ timeout: 15_000 });
	return id;
}

async function expectRefs(page: Page) {
	const conv = page.locator(".ds-conv").first();
	await expect(
		conv.locator('a[href*="/work/demo"], a[href^="/tmp"]'),
	).toHaveCount(0);
	await expect(ref(page, "QA report")).toHaveAttribute(
		"title",
		"Open out/qa/report.html",
	);
	await expect(ref(page, "refresh.ts")).toHaveAttribute(
		"title",
		"Open src/auth/refresh.ts",
	);
	await expect(ref(page, "run log")).toHaveAttribute(
		"title",
		"Copy /tmp/demo-run.log",
	);
	const docs = conv.getByRole("link", { name: "docs", exact: true });
	await expect(docs).toHaveAttribute("target", "_blank");
}

async function expectCopyOutside(page: Page) {
	const before = page.url();
	await ref(page, "run log").click();
	await expect(page.getByText("Path copied")).toBeVisible();
	expect(await copies(page)).toContain("/tmp/demo-run.log");
	expect(page.url()).toBe(before);
}

async function expectFileKeys(view: Locator) {
	const code = view
		.getByRole("region", { name: "File contents: refresh.ts" })
		.locator("pre");
	const status = view.getByText(/^Line \d+ of \d+$/);
	await expect(view.locator(".fv-hl")).toContainText(
		"export async function refresh",
	);
	await code.focus();
	await code.press("ArrowDown");
	await expect(status).toHaveText("Line 8 of 12");
	await code.press("Home");
	await expect(status).toHaveText("Line 1 of 12");
	await code.press("End");
	await expect(status).toHaveText("Line 12 of 12");
	await code.press("Control+f");
	const find = view.getByRole("searchbox", { name: "Find in file" });
	await expect(find).toBeFocused();
	await find.fill("session");
	await expect(view.getByText(/^1 of \d+ matching lines$/)).toBeVisible();
	await find.press("Enter");
	await expect(view.getByText(/^2 of \d+ matching lines$/)).toBeVisible();
	await find.press("Shift+Enter");
	await expect(view.getByText(/^1 of \d+ matching lines$/)).toBeVisible();
	await find.press("Escape");
	await expect(code).toBeFocused();
	await code.press("Control+g");
	const line = view.getByRole("spinbutton", { name: "Line number" });
	await expect(line).toBeFocused();
	await line.fill("4");
	await line.press("Enter");
	await expect(code).toBeFocused();
	await expect(status).toHaveText("Line 4 of 12");
	await expect(view.locator(".fv-hl")).toContainText("const lock");
}

async function expectChildFile(page: Page, shared = false, archived = false) {
	const parent = await agentId(page.request, "name=apparish-auth");
	const url = (id: string) => `/api/v1/agents/${encodeURIComponent(id)}`;
	const list = await apiGet<{ items: { id: string }[] }>(
		page.request,
		`${url(parent)}/subagents`,
	);
	const child = list.items[0]!;
	const cwd = shared
		? (await apiGet<{ cwd: string }>(page.request, url(parent))).cwd
		: "/work/separate-child";
	expect(cwd).toBeTruthy();
	const path = "README.md";
	await page.route(
		(u) => u.pathname === `/api/v1/subagents/${encodeURIComponent(child.id)}`,
		(route) =>
			route.fulfill({
				json: {
					...child,
					cwd,
					...(archived && {
						archived: true,
						state: "done",
						canReadChanges: false,
						canStop: false,
						messaging: {
							mode: "parent",
							note: "This archived conversation is read-only.",
						},
					}),
				},
			}),
	);
	await page.route(
		(u) => u.pathname === `${url(child.id)}/transcript`,
		(route) =>
			route.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						{
							id: "child-edit",
							ts: 1,
							role: "assistant",
							kind: "tool_call",
							text: "",
							tool: {
								name: "Edit",
								callId: "child-edit",
								input: {
									file_path: `${cwd}/${path}`,
									old_string: "before",
									new_string: "after",
								},
								done: true,
							},
						},
						{
							id: "child-edit-result",
							ts: 2,
							role: "tool",
							kind: "tool_result",
							text: "Updated",
							tool: { name: "Edit", callId: "child-edit" },
						},
						{
							id: "child-next-turn",
							ts: 3,
							role: "user",
							kind: "text",
							text: "Which file?",
						},
						{
							id: "child-worktree-link",
							ts: Date.now(),
							role: "assistant",
							kind: "text",
							text: `[Child README](${shared ? "./" : `file://${cwd}/`}${path}#L2)`,
						},
					],
				},
			}),
	);
	await page.route(
		(u) => u.pathname === `${url(child.id)}/files/content`,
		(route) =>
			route.fulfill({
				json: {
					agent: child.id,
					path,
					available: true,
					kind: "text",
					text: "Introduction\nChild worktree contents",
				},
			}),
	);
	await page.route(
		(u) => u.pathname === `${url(child.id)}/files/tree`,
		(route) =>
			route.fulfill({
				json: {
					agent: child.id,
					path: "",
					available: true,
					entries: [{ name: path, path, kind: "file" }],
				},
			}),
	);
	const chat = `#/s/${encodeURIComponent(child.id)}`;
	await page.goto(`/${chat}`);
	await page.getByRole("button", { name: /Changed 1 file/ }).click();
	await page
		.getByRole("button", { name: "Open README.md", exact: true })
		.click();
	await expect(page).toHaveURL(
		(u) => u.hash === `#/file/${encodeURIComponent(child.id)}?path=README.md`,
	);
	await expect(
		page.getByText("Child worktree contents", { exact: true }).first(),
	).toBeVisible();
	await page.getByRole("button", { name: "Close file viewer" }).click();
	await expect(page).toHaveURL((u) => u.hash === chat);
	await page.getByRole("button", { name: "Files", exact: true }).click();
	await expect(page).toHaveURL(
		(u) => u.hash === `#/file/${encodeURIComponent(child.id)}`,
	);
	await page.getByRole("button", { name: "Close file viewer" }).click();
	await expect(page).toHaveURL((u) => u.hash === chat);
	await page.getByRole("button", { name: "Child README", exact: true }).click();
	await expect(page).toHaveURL(
		(u) =>
			u.hash === `#/file/${encodeURIComponent(child.id)}?path=README.md&line=2`,
	);
	await expect(page.locator(".fv-line-position:visible")).toHaveText(
		"Line 2 of 2",
	);
	await expect(
		page.getByText("Child worktree contents", { exact: true }).first(),
	).toBeVisible();
	await page.getByRole("button", { name: "Copy path", exact: true }).click();
	expect(await copies(page)).toContain(`${cwd}/${path}`);
	const file = page.url();
	await page.getByRole("button", { name: "Review lines", exact: true }).click();
	if (archived) {
		await expect(
			page.getByRole("button", { name: "Add to chat", exact: true }),
		).toBeDisabled();
		await page.getByRole("button", { name: "Copy quote" }).click();
		expect(await copies(page)).toContain(
			"README.md:2 (File)\n\n    Child worktree contents\n\n",
		);
		await page.getByRole("button", { name: "Close file viewer" }).click();
		await expect(page).toHaveURL((u) => u.hash === chat);
		await expect(page.locator(".composer textarea:visible")).toHaveCount(0);
		return;
	}
	await page.getByRole("button", { name: "Add to chat", exact: true }).click();
	await expect(page).toHaveURL((u) => u.hash === chat);
	await expect(page.locator(".composer textarea:visible")).toHaveValue(
		/Child worktree contents/,
	);
	await page.goto(file);
	await page
		.getByRole("button", { name: "Close file viewer", exact: true })
		.click();
	await expect(page).toHaveURL((u) => u.hash === chat);
}

test.describe("file viewer", () => {
	test.beforeEach(async ({ page }) => {
		await recordCopies(page);
	});

	test("a child file opens in its own worktree and closes to its chat", async ({
		page,
	}) => {
		await expectChildFile(page);
	});

	test("an archived child's file opens in its own worktree for read-only review", async ({
		page,
	}) => {
		await expectChildFile(page, false, true);
	});

	test("a child sharing its parent folder keeps file quotes in its own chat", async ({
		page,
	}) => {
		await expectChildFile(page, true);
	});

	test("keyboard controls find text and move between source lines", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, "fixture=blocks");
		await page.goto(
			`/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts&line=7`,
		);
		const view = phone
			? topPage(page).getByTestId("files-page")
			: page.getByRole("main", { name: "Files" });
		await expectFileKeys(view);
		if (phone) {
			await view.getByRole("button", { name: "Go to line" }).click();
			await view.getByRole("spinbutton", { name: "Line number" }).fill("7");
			await view.getByRole("button", { name: "Go", exact: true }).click();
			await expect(view.getByText("Line 7 of 12")).toBeVisible();
			return;
		}
		const tree = view.getByRole("list", { name: "Folder tree" });
		const refresh = tree.getByRole("button", { name: "refresh.ts" });
		const auth = tree.getByRole("button", { name: "auth", exact: true });
		await refresh.focus();
		await refresh.press("ArrowLeft");
		await expect(auth).toBeFocused();
		await auth.press("ArrowLeft");
		await expect(auth).toHaveAttribute("aria-expanded", "false");
		await auth.press("ArrowRight");
		await expect(refresh).toBeVisible();
		await auth.press("ArrowRight");
		await expect(refresh).toBeFocused();
		await refresh.press("ArrowDown");
		const session = tree.getByRole("button", { name: "session.ts" });
		await expect(session).toBeFocused();
		await session.press("Enter");
		await expect(page).toHaveURL(fileUrl(id, "src/auth/session.ts"));
	});

	test("file references in a transcript: open inside, copy outside", async ({
		page,
	}) => {
		const phone = isPhone();
		const id = await openGallery(page);
		await expectRefs(page);
		await expectCopyOutside(page);

		await ref(page, "QA report").click();
		await expect(page).toHaveURL(fileUrl(id, "out/qa/report.html"));
		const container = phone
			? topPage(page)
			: page.getByRole("main", { name: "Files" });
		if (phone)
			await expect(container.locator("ion-title")).toContainText("report.html");
		await expect(container.locator(".ds-code")).toContainText(
			"All checks passed.",
		);
		const crumbs = container.getByRole("navigation", { name: "Path" });
		if (!phone) {
			await expect(crumbs).toContainText("demo");
			await expect(crumbs.locator('[aria-current="page"]')).toHaveText(
				"report.html",
			);
			await expect(
				container.locator(".fv-node.is-current", { hasText: "report.html" }),
			).toBeVisible();
		}

		await crumbs.getByRole("button", { name: "out", exact: true }).click();
		if (phone) {
			await expect(page).toHaveURL(fileUrl(id, "out"));
			await topPage(page)
				.getByRole("button", { name: "Close file viewer" })
				.click();
			await expect(page).toHaveURL(
				new RegExp(`#/a/${encodeURIComponent(id)}$`),
			);
			return;
		}
		await container.getByRole("button", { name: "Close file viewer" }).click();
		await ref(page, "refresh.ts").click();
		await expect(page).toHaveURL(fileUrl(id, "src/auth/refresh.ts"));
		await expect(container.locator(".ds-code")).toContainText("const lock");
	});

	test("a line in the route is marked and in view", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "fixture=blocks");
		await page.goto(
			`/#/file/${encodeURIComponent(id)}?path=src%2Fauth%2Frefresh.ts&line=7`,
		);
		await expect(page.locator(".ds-code-line.fv-hl")).toContainText(
			"export async function refresh",
		);
	});

	test("folders, Copy path and Open in Changes", async ({ page, request }) => {
		const phone = isPhone();
		const id = await agentId(request, "name=apparish-auth");
		if (phone) {
			await page.goto(`/#/file/${encodeURIComponent(id)}`);
			await topPage(page)
				.getByRole("group", { name: "Files" })
				.getByRole("button", { name: "src" })
				.click();
			await expect(page).toHaveURL(/\?path=src$/);
			await expect(topPage(page).locator("ion-title")).toContainText("src");
			await topPage(page)
				.getByRole("group", { name: "Files" })
				.getByRole("button", { name: "auth" })
				.click();
			await topPage(page)
				.getByRole("group", { name: "Files" })
				.getByRole("button", { name: "refresh.ts" })
				.click();
			const p = topPage(page);
			await expect(p.locator(".ds-code")).toContainText(
				"const lock = new Mutex();",
			);
			expect(await contrastFailures(page, ".fv-phone .fv-head *")).toEqual([]);
			await p.getByRole("button", { name: "Copy path" }).click();
			await expect(page.getByText("Path copied")).toBeVisible();
			expect(await copies(page)).toContain(
				"~/Projects/apparish/src/auth/refresh.ts",
			);
			await p.getByRole("button", { name: "Open in Changes" }).click();
			await expect(page).toHaveURL(
				/#\/changes\/.*\?f=src%2Fauth%2Frefresh\.ts&mode=worktree$/,
			);
			return;
		}

		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Files", exact: true })
			.click();
		await expect(page).toHaveURL(
			new RegExp(`#/file/${encodeURIComponent(id)}$`),
		);
		const main = page.getByRole("main", { name: "Files" });
		const folder = main.getByRole("list", { name: "Files" });
		await expect(folder.getByRole("button")).toHaveText([
			"bin",
			"docs",
			"out",
			"src",
			".env.local",
			"package.json",
			"README.md",
		]);
		await folder.getByRole("button", { name: "src", exact: true }).click();
		await expect(folder.getByRole("button")).toHaveText(["auth", "util"]);

		const tree = main.getByRole("list", { name: "Folder tree" });
		await tree.getByRole("button", { name: "docs", exact: true }).click();
		await tree.getByRole("button", { name: "shot.png", exact: true }).click();
		await expect(main.getByRole("img", { name: "shot.png" })).toBeVisible();
		await tree.getByRole("button", { name: "bin", exact: true }).click();
		await tree.getByRole("button", { name: "tool", exact: true }).click();
		await expect(main).toContainText("Binary file (8 B). Not shown.");
		await expect(
			main.getByRole("button", { name: "Open in Changes" }),
		).toHaveCount(0);

		await expect(
			tree.getByRole("button", { name: "src", exact: true }),
		).toHaveAttribute("aria-expanded", "true");
		await tree.getByRole("button", { name: "auth", exact: true }).click();
		await tree.getByRole("button", { name: "refresh.ts", exact: true }).click();
		await expect(main.locator(".ds-code")).toContainText(
			"const lock = new Mutex();",
		);
		expect(await contrastFailures(page, ".fv *")).toEqual([]);

		await main.getByRole("button", { name: "Copy path" }).click();
		await expect(page.getByText("Path copied")).toBeVisible();
		expect(await copies(page)).toContain(
			"~/Projects/apparish/src/auth/refresh.ts",
		);

		await main.getByRole("button", { name: "Open in Changes" }).click();
		await expect(page).toHaveURL(
			new RegExp(
				`#/changes/${encodeURIComponent(id)}\\?f=src%2Fauth%2Frefresh\\.ts&mode=worktree$`,
			),
		);
		await expect(
			page
				.getByRole("complementary", { name: "Changes" })
				.locator(".cv-file.current"),
		).toContainText("refresh.ts");
	});

	test("a secret-looking file shows only after Show", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, "name=apparish-auth");
		if (phone) {
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await topPage(page).getByRole("button", { name: "More" }).click();
			await page.getByRole("menuitem", { name: "Files", exact: true }).click();
			await expect(page).toHaveURL(
				new RegExp(`#/file/${encodeURIComponent(id)}$`),
			);
			await topPage(page)
				.getByRole("group", { name: "Files" })
				.getByRole("button", { name: ".env.local" })
				.click();
			const p = topPage(page);
			await expect(p).toContainText("This file may hold secrets");
			await expect(p).not.toContainText("API_TOKEN");
			expect(await contrastFailures(page, ".fv-phone .fv-secret *")).toEqual(
				[],
			);
			await p.getByRole("button", { name: "Show", exact: true }).click();
			await expect(p.locator(".ds-code")).toContainText("API_TOKEN=");
			return;
		}
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=.env.local`);
		const main = page.getByRole("main", { name: "Files" });
		await expect(main).toContainText("This file may hold secrets");
		await expect(main).not.toContainText("API_TOKEN");
		await main.getByRole("button", { name: "Show", exact: true }).click();
		await expect(main.locator(".ds-code")).toContainText("API_TOKEN=");
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=README.md`);
		await expect(main.locator(".ds-code")).toContainText("# demo");
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=.env.local`);
		await expect(main).toContainText("This file may hold secrets");
	});

	test("a path that isn't there says so", async ({ page, request }) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`/#/file/${encodeURIComponent(id)}?path=nope.txt`);
		await expect(page.getByRole("main", { name: "Files" })).toContainText(
			"This file isn't in the agent's folder.",
		);
	});
});
