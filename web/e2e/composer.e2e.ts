import { agentId, allowError, describe, expect, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	mockRealtime,
	openComposer,
	PNG,
	plusMenu,
	restoreMock,
	withMockSession,
} from "./helpers.ts";

function dispatch({
	kind,
	files,
	text,
}: {
	kind: string;
	files: { name: string; type: string; b64?: string; text?: string }[];
	text?: string;
}) {
	const dt = new DataTransfer();
	for (const f of files)
		dt.items.add(
			new File(
				[
					f.b64
						? Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))
						: (f.text ?? ""),
				],
				f.name,
				{ type: f.type },
			),
		);
	if (text) dt.setData("text/plain", text);
	const ta = document.querySelector<HTMLTextAreaElement>(
		".composer .composer-input",
	)!;
	const target = kind === "paste" ? ta : ta.closest(".composer")!;
	const init = { bubbles: true, cancelable: true };
	target.dispatchEvent(
		kind === "paste"
			? new ClipboardEvent("paste", { ...init, clipboardData: dt })
			: new DragEvent(kind, { ...init, dataTransfer: dt }),
	);
	return null;
}

describe("composer", { tags: ["phone"] }, () => {
	test("attach, send, @ mention chip, draft persistence, and direct-child file actions", async ({
		browser,
		screen,
		request,
	}) => {
		const home = await agentId(request, "name=apparish-auth");
		const composer = await openComposer(browser, request, "name=apparish-auth");
		const shown = browser.locator(".composer").last();
		const field = shown.getByRole("textbox", { name: "Message" });
		if (await isPhone(browser)) {
			await expect(
				(await plusMenu(screen, composer)).getByRole("menuitem", {
					name: "Photo Library",
				}),
			).toBeVisible();
			await browser.keyboard.press("Escape");
		}
		await composer.getByTestId("attach-files").setInputFiles([
			{
				name: "notes.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("hi\n"),
			},
			{ name: "shot.png", mimeType: "image/png", buffer: PNG },
		]);
		const tiles = shown.getByTestId("attachment");
		await expect(tiles.nth(1)).toHaveAttribute("data-state", "done");
		await field.click();
		await field.pressSequentially("Review @composer");
		await expect(
			screen
				.getByRole("listbox", { name: "Files" })
				.getByRole("option")
				.first(),
		).toContainText("Composer.tsx");
		await field.press("Enter");
		await expect(field).toHaveValue("Review @web/src/components/Composer.tsx ");
		await browser.reload();
		await expect(tiles).toHaveCount(2);

		const sent = browser.waitForResponse(
			(r) =>
				r.request.method === "POST" &&
				new URL(r.url).pathname === "/api/v1/send",
		);
		await shown
			.getByRole("button", { name: /^(?:Send|Queue message)$/ })
			.click();
		expect(JSON.parse((await sent).request.postData ?? "{}")).toMatchObject({
			ids: [home],
			imageRefs: [expect.stringMatching(/^[A-Za-z0-9_-]{24}$/)],
		});
		await expect(
			browser
				.locator(".ds-turn--user, .ds-turn--peer.is-app")
				.filter({ hasText: /Review/ })
				.getByRole("list", { name: "Attachments" }),
		).toContainText("notes.txt");

		const { items } = await apiGet<{
			items: { id: string; subagents?: { total: number } }[];
		}>(
			request,
			"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
		);
		const child = `${items.find((x) => x.subagents?.total)!.id}/sub:ses_mockkid`;
		await withMockSession(browser, request);
		await browser.goto(`/#/s/${encodeURIComponent(child)}`);
		await expect(browser.locator('[data-messaging="direct"]')).toBeVisible();
		const c2 = browser.locator("[data-subagent-page] .composer").last();
		await browser
			.locator("[data-subagent-page] .composer .composer-input")
			.last()
			.pressSequentially("@composer");
		await screen.getByRole("option", { name: /Composer.tsx/ }).click();
		await c2.getByTestId("attach-files").setInputFiles({
			name: "child-note.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("for child"),
		});
		await expect(c2.getByTestId("attachment")).toHaveAttribute(
			"data-state",
			"done",
		);
		await browser.goto(`/#/s/${encodeURIComponent(`${home}/sub:a1explore`)}`);
		await expect(
			browser
				.locator("[data-subagent-page]")
				.last()
				.getByTestId("attach-files"),
		).toHaveCount(0);
	});

	test("paste prioritizes a photo over its caption and accepts item-only clipboard images", async ({
		browser,
		request,
	}) => {
		const composer = await openComposer(browser, request, "name=apparish-auth");
		await expect(composer).toHaveAttribute("data-attach", "ready");
		for (const itemsOnly of [false, true]) {
			const prevented = await browser.evaluate<
				boolean,
				{ itemsOnly: boolean; b64: string }
			>(
				({ itemsOnly, b64 }) => {
					const el = document.querySelector(".composer .composer-input")!;
					const image = new File(
						[Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))],
						"photo.png",
						{ type: "image/png" },
					);
					const event = new Event("paste", { bubbles: true, cancelable: true });
					Object.defineProperty(event, "clipboardData", {
						value: {
							files: itemsOnly ? [] : [image],
							items: [{ kind: "file", getAsFile: () => image }],
							getData: () => "Photo caption",
						},
					});
					return !el.dispatchEvent(event);
				},
				{ itemsOnly, b64: PNG.toString("base64") },
			);
			expect(prevented).toBe(true);
			await expect(composer.getByTestId("attachment")).toHaveCount(
				itemsOnly ? 2 : 1,
			);
		}
	});

	test("phone + menu OR desktop paste, drag-drop, preview, and unproven upload prompt", async ({
		browser,
		screen,
		request,
	}) => {
		const composer = await openComposer(browser, request, "name=apparish-auth");
		if (await isPhone(browser)) {
			const menu = await plusMenu(screen, composer);
			await expect(
				menu.getByRole("menuitem", { name: "Photo Library" }),
			).toBeVisible();
			await expect(
				menu.getByRole("menuitem", { name: "Don't wake" }),
			).toHaveCount(0);
			await menu.getByRole("menuitem", { name: "Expect a reply" }).click();
			await expect(
				composer.getByRole("button", { name: "Message options: expect reply" }),
			).toBeVisible();
			return;
		}
		await browser.evaluate(dispatch, {
			kind: "paste",
			files: [
				{ name: "image.png", type: "image/png", b64: PNG.toString("base64") },
			],
		});
		await browser.evaluate(dispatch, {
			kind: "paste",
			files: [],
			text: "x".repeat(40 * 1024),
		});
		await expect(
			screen.getByText(/^Large paste attached as Pasted text/),
		).toBeVisible();
		await browser.evaluate(dispatch, {
			kind: "drop",
			files: [{ name: "dropped.md", type: "text/markdown", text: "# hi" }],
		});
		await expect(composer.getByTestId("attachment")).toHaveCount(3);
		await browser.evaluate(() => {
			localStorage.clear();
			sessionStorage.clear();
			return null;
		});

		await browser.addInitScript(() => {
			localStorage.clear();
			sessionStorage.clear();
			(window as { __pulsarE2E?: object }).__pulsarE2E = {};
		});
		await browser.goto("/");
		await browser.evaluate(
			(a) => {
				location.hash = `#/a/${encodeURIComponent(a)}`;
				return null;
			},
			await agentId(request, "name=apparish-auth"),
		);
		const c2 = browser.locator(".composer").last();
		await c2
			.getByTestId("attach-files")
			.setInputFiles([
				{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") },
			]);
		await expect(
			screen.getByRole("dialog", { name: "Confirm it's you" }),
		).toBeVisible();
		await browser.keyboard.press("Escape");
		await expect(c2.getByTestId("attachment")).toHaveCount(0);
	});

	test("a message comes back when you cancel the passkey prompt after typing more", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		const composer = await openComposer(
			browser,
			request,
			"name=codex@apparish branch=feat/billing",
		);
		let answer = () => {};
		const held = new Promise<void>((ok) => {
			answer = ok;
		});
		await browser.route("**/api/v1/send", async (route) => {
			await held;
			await route.fulfill({
				status: 401,
				json: { error: { code: "session_required", message: "Confirm first" } },
			});
		});
		const field = browser.locator(".composer .composer-input").last();
		await field.fill("the first message");
		await composer.getByRole("button", { name: "Send" }).click();
		await expect(field).toHaveValue("");
		await field.fill("x");
		answer();
		await screen
			.getByRole("dialog", { name: "Confirm it's you" })
			.getByRole("button", { name: "Close" })
			.click();
		await expect(field).toHaveValue("the first message\n\nx");
		allowError(errors, /401/);
	});

	test("removing a mention chip leaves a mention with a longer path", async ({
		browser,
		screen,
		request,
	}) => {
		await browser.route("**/agents/*/files*", (route) => {
			const q = new URL(route.request.url).searchParams.get("q") ?? "";
			return route.fulfill({
				json: {
					agent: "x",
					available: true,
					items: q.startsWith("src/")
						? [{ path: "src/app.tsx", kind: "file" }]
						: q
							? [{ path: "src/app.ts", kind: "file" }]
							: [{ path: "src", kind: "dir" }],
				},
			});
		});
		await openComposer(browser, request, "name=apparish-auth");
		const composer = browser.locator(".composer").last();
		const field = browser.locator(".composer .composer-input").last();
		await field.click();
		await field.pressSequentially("@");
		await screen.getByRole("option", { name: /src/ }).click();
		await screen.getByRole("option", { name: /app\.tsx/ }).click();
		await expect(field).toHaveValue("@src/app.tsx ");
		await expect(
			composer.getByRole("button", { name: /^Remove @/ }),
		).toHaveCount(1);
		await field.pressSequentially("@a");
		await screen.getByRole("option", { name: /app\.ts\b/ }).click();
		await expect(field).toHaveValue("@src/app.tsx @src/app.ts ");
		await composer.getByRole("button", { name: "Remove @src/app.ts" }).click();
		await expect(field).toHaveValue("@src/app.tsx ");
	});

	test("Enter waits for the files of the typed name, and a failed search says so", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		const held = Promise.withResolvers<void>();
		await browser.route("**/agents/*/files*", async (route) => {
			const q = new URL(route.request.url).searchParams.get("q") ?? "";
			if (q === "off") return route.abort();
			if (q === "new") await held.promise;
			return route.fulfill({
				json: {
					agent: "x",
					available: true,
					items: [{ path: `${q}.ts`, kind: "file" }],
				},
			});
		});
		await openComposer(browser, request, "name=apparish-auth");
		const field = browser.locator(".composer .composer-input").last();
		await field.click();
		await field.pressSequentially("@old");
		await expect(screen.getByRole("option", { name: /old\.ts/ })).toBeVisible();
		await field.press("Enter");
		await expect(field).toHaveValue("@old.ts ");
		await field.pressSequentially("@new");
		await field.press("Enter");
		await field.press("Tab");
		await expect(field).toHaveValue("@old.ts @new");
		held.resolve();
		await expect(screen.getByRole("option", { name: /new\.ts/ })).toBeVisible();
		await field.press("Enter");
		await expect(field).toHaveValue("@old.ts @new.ts ");
		await field.pressSequentially("@off");
		await expect(screen.getByRole("listbox", { name: "Files" })).toContainText(
			"Couldn't search the files.",
		);
		allowError(errors, /Failed to fetch|ERR_FAILED/);
	});

	test("chat mode sends to people only, and keeps files and newer text", async ({
		browser,
		screen,
		request,
		errors,
	}) => {
		await browser.goto("/");
		test.skip(
			!(await isPhone(browser)),
			"Only the phone composer has the chat switch.",
		);
		const id = await agentId(request, "name=apparish-auth");
		await mockRealtime(request, { action: "share", id });
		const chats: string[] = [];
		const sends: string[] = [];
		const held = Promise.withResolvers<void>();
		await browser.route("**/sharing/chat", async (route) => {
			chats.push(JSON.parse(route.request.postData ?? "{}").body);
			await held.promise;
			return route.fulfill({ json: { id: "c1" } });
		});
		await browser.route("**/api/v1/send", async (route) => {
			sends.push(route.request.url);
			await route.continue();
		});
		const composer = await openComposer(browser, request, "name=apparish-auth");
		const field = browser.locator(".composer .composer-input").last();
		const send = composer.getByRole("button", {
			name: /^(?:Send|Queue message)$/,
		});
		await composer.getByTestId("chat-mode-toggle").click();
		await field.fill("lunch at noon?");
		await send.click();
		await expect.poll(() => chats).toEqual(["lunch at noon?"]);
		await field.fill("newer text");
		held.resolve();
		await expect(
			screen.getByText("Sent to session chat").first(),
		).toBeVisible();
		await expect(field).toHaveValue("newer text");
		await composer.getByTestId("attach-files").setInputFiles({
			name: "notes.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("hi"),
		});
		const tile = composer.getByTestId("attachment");
		await expect(tile).toHaveAttribute("data-state", "done");
		await send.click();
		await expect(
			screen.getByText("Remove the attachments", { exact: false }).first(),
		).toBeVisible();
		await expect(tile).toHaveCount(1);
		await tile.getByRole("button", { name: "Remove notes.txt" }).click();
		await send.click();
		await expect(field).toHaveValue("");
		expect(chats).toEqual(["lunch at noon?", "newer text"]);
		allowError(errors, /.*/);
		await restoreMock(request);
		expect(sends).toEqual([]);
	});

	for (const busy of [true, false])
		test(
			busy
				? "model change waits for idle"
				: "change the session model and keep the draft",
			async ({ browser, screen, request }) => {
				let loads = 0;
				await browser.route("**/agents/*/commands", async (route) => {
					loads++;
					const json = (await (await route.fetch()).json()) as Record<
						string,
						unknown
					>;
					json.commands = [
						{
							name: "model",
							source: "agent",
							currentArgument: "alpha",
							argumentChoices: [
								{ value: "alpha", label: "First model" },
								{ value: "provider/beta", label: "Second model" },
							],
						},
					];
					await route.fulfill({ json: json as never });
				});
				await openComposer(
					browser,
					request,
					busy
						? "name=codex@apparish machine=studio"
						: "name=omp@apparish machine=studio",
				);
				const field = browser.locator(".composer .composer-input").last();
				await field.fill("My draft");
				const chip = screen.getByTestId("model-chip");
				await chip.click();
				const second = screen.getByRole("option", { name: /Second model/ });
				await expect(second).toBeVisible();
				if (busy) {
					await expect(second).toBeDisabled();
					return;
				}
				await screen.getByPlaceholder("Search models").fill("beta");
				await second.click();
				await expect(chip).toContainText("Second model");
				await expect(field).toHaveValue("My draft");
				const ran = await apiGet<{ line: string }[]>(
					request,
					"/api/v1/__mock/commands",
				);
				expect(ran.at(-1)?.line).toBe("/model provider/beta");
				const before = loads;
				await chip.click();
				await expect.poll(() => loads).toBeGreaterThan(before);
			},
		);
});
