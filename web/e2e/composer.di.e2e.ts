import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	openComposer,
	PNG,
	plusMenu,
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
}

test("attach, send, @ mention chip, draft persistence, and direct-child file actions", async ({
	page,
	request,
}) => {
	const home = await agentId(request, "name=apparish-auth");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const shown = page.locator(".composer:visible").last();
	const field = shown.getByRole("textbox", { name: "Message" });
	if (isPhone()) {
		await expect(
			(await plusMenu(page, composer)).getByRole("menuitem", {
				name: "Photo Library",
			}),
		).toBeVisible();
		await page.keyboard.press("Escape");
	}
	await composer.getByTestId("attach-files").setInputFiles([
		{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi\n") },
		{ name: "shot.png", mimeType: "image/png", buffer: PNG },
	]);
	const tiles = shown.getByTestId("attachment");
	await expect(tiles.nth(1)).toHaveAttribute("data-state", "done");
	await field.click();
	await field.pressSequentially("Review @composer");
	await expect(
		page.getByRole("listbox", { name: "Files" }).getByRole("option").first(),
	).toContainText("Composer.tsx");
	await field.press("Enter");
	await expect(field).toHaveValue("Review @web/src/components/Composer.tsx ");
	await page.reload();
	await expect(tiles).toHaveCount(2);

	const sent = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			new URL(r.url()).pathname === "/api/v1/send",
	);
	await shown.getByRole("button", { name: /^(?:Send|Queue message)$/ }).click();
	expect((await sent).request().postDataJSON()).toMatchObject({
		ids: [home],
		imageRefs: [expect.stringMatching(/^[A-Za-z0-9_-]{24}$/)],
	});
	await expect(
		page
			.locator(".ds-turn--user, .ds-turn--peer.is-app")
			.filter({ has: page.getByText(/Review/) })
			.getByRole("list", { name: "Attachments" }),
	).toContainText("notes.txt");

	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	const child = `${items.find((x) => x.subagents?.total)!.id}/sub:ses_mockkid`;
	await withMockSession(page, request);
	await page.goto(`/#/s/${encodeURIComponent(child)}`);
	await expect(page.locator('[data-messaging="direct"]')).toBeVisible();
	const c2 = page.locator("[data-subagent-page]").last().locator(".composer");
	await c2.locator(".composer-input").pressSequentially("@composer");
	await page.getByRole("option", { name: /Composer.tsx/ }).click();
	await c2.getByTestId("attach-files").setInputFiles({
		name: "child-note.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("for child"),
	});
	await expect(c2.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"done",
	);
	await page.goto(`/#/s/${encodeURIComponent(`${home}/sub:a1explore`)}`);
	await expect(
		page.locator("[data-subagent-page]").last().getByTestId("attach-files"),
	).toHaveCount(0);
});

test("paste prioritizes a photo over its caption and accepts item-only clipboard images", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	await expect(composer).toHaveAttribute("data-attach", "ready");
	const field = composer.locator(".composer-input");
	for (const itemsOnly of [false, true]) {
		const prevented = await field.evaluate(
			(el, { itemsOnly, b64 }) => {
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
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	if (isPhone()) {
		const menu = await plusMenu(page, composer);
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
	await page.evaluate(dispatch, {
		kind: "paste",
		files: [
			{ name: "image.png", type: "image/png", b64: PNG.toString("base64") },
		],
	});
	await page.evaluate(dispatch, {
		kind: "paste",
		files: [],
		text: "x".repeat(40 * 1024),
	});
	await expect(
		page.getByText(/^Large paste attached as Pasted text/),
	).toBeVisible();
	await page.evaluate(dispatch, {
		kind: "drop",
		files: [{ name: "dropped.md", type: "text/markdown", text: "# hi" }],
	});
	await expect(composer.getByTestId("attachment")).toHaveCount(3);
	await page.evaluate(() => {
		localStorage.clear();
		sessionStorage.clear();
	});

	await page.addInitScript(() => {
		localStorage.clear();
		sessionStorage.clear();
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await page.goto("/");
	await page.evaluate(
		(a) => (location.hash = `#/a/${encodeURIComponent(a)}`),
		await agentId(request, "name=apparish-auth"),
	);
	const c2 = page.locator(".composer").last();
	await c2
		.getByTestId("attach-files")
		.setInputFiles([
			{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") },
		]);
	await expect(
		page.getByRole("dialog", { name: "Confirm it's you" }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(c2.getByTestId("attachment")).toHaveCount(0);
});

test("a message comes back when you cancel the passkey prompt after typing more", async ({
	page,
	request,
	errors,
}) => {
	const composer = await openComposer(
		page,
		request,
		"name=codex@apparish branch=feat/billing",
	);
	let answer = () => {};
	const held = new Promise<void>((ok) => {
		answer = ok;
	});
	await page.route("**/api/v1/send", async (route) => {
		await held;
		await route.fulfill({
			status: 401,
			json: { error: { code: "session_required", message: "Confirm first" } },
		});
	});
	const field = composer.locator(".composer-input");
	await field.fill("the first message");
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(field).toHaveValue("");
	await field.fill("x");
	answer();
	await page
		.getByRole("dialog", { name: "Confirm it's you" })
		.getByRole("button", { name: "Close" })
		.click();
	await expect(field).toHaveValue("the first message\n\nx");
	errors.splice(0, errors.length, ...errors.filter((e) => !/ 401 /.test(e)));
});

test("removing a mention chip leaves a mention with a longer path", async ({
	page,
	request,
}) => {
	await page.route("**/agents/*/files*", (route) => {
		const q = new URL(route.request().url()).searchParams.get("q") ?? "";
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
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("@");
	await page.getByRole("option", { name: /src/ }).click();
	await page.getByRole("option", { name: /app\.tsx/ }).click();
	await expect(field).toHaveValue("@src/app.tsx ");
	// The folder was only a step to the file: it has no chip of its own.
	await expect(composer.getByRole("button", { name: /^Remove @/ })).toHaveCount(
		1,
	);
	await field.pressSequentially("@a");
	await page.getByRole("option", { name: /app\.ts\b/ }).click();
	await expect(field).toHaveValue("@src/app.tsx @src/app.ts ");
	await composer
		.getByRole("button", { name: "Remove @src/app.ts", exact: true })
		.click();
	await expect(field).toHaveValue("@src/app.tsx ");
});

test("Enter waits for the files of the typed name, and a failed search says so", async ({
	page,
	request,
	errors,
}) => {
	const held = Promise.withResolvers<void>();
	await page.route("**/agents/*/files*", async (route) => {
		const q = new URL(route.request().url()).searchParams.get("q") ?? "";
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
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("@old");
	await expect(page.getByRole("option", { name: /old\.ts/ })).toBeVisible();
	await field.press("Enter");
	await expect(field).toHaveValue("@old.ts ");
	await field.pressSequentially("@new");
	await field.press("Enter");
	await field.press("Tab");
	await expect(field).toHaveValue("@old.ts @new");
	held.resolve();
	await expect(page.getByRole("option", { name: /new\.ts/ })).toBeVisible();
	await field.press("Enter");
	await expect(field).toHaveValue("@old.ts @new.ts ");
	await field.pressSequentially("@off");
	await expect(page.getByRole("listbox", { name: "Files" })).toContainText(
		"Couldn't search the files.",
	);
	// The failed request is the subject of this test.
	errors.length = 0;
});

test("chat mode sends to people only, and keeps files and newer text", async ({
	page,
	request,
	errors,
}) => {
	test.skip(!isPhone(), "Only the phone composer has the chat switch.");
	const id = await agentId(request, "name=apparish-auth");
	await page.route("**/api/v1/**", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const url = route.request().url();
		if (
			!/\/api\/v1\/(agents|live|bootstrap|home)/.test(url) ||
			/stream/.test(url)
		)
			return route.fallback();
		const res = await route.fetch();
		const text = await res.text();
		return route.fulfill({
			response: res,
			body: text.replaceAll(
				`"id":"${id}",`,
				`"id":"${id}","sharedRevision":1,`,
			),
		});
	});
	const chats: string[] = [];
	const sends: string[] = [];
	const held = Promise.withResolvers<void>();
	await page.route("**/sharing/chat", async (route) => {
		chats.push(route.request().postDataJSON().body);
		await held.promise;
		return route.fulfill({ json: { id: "c1" } });
	});
	page.on("request", (r) => {
		if (r.method() === "POST" && r.url().endsWith("/api/v1/send"))
			sends.push(r.url());
	});
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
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
		page.getByText("Sent to session chat", { exact: true }).first(),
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
		page.getByText("Remove the attachments", { exact: false }).first(),
	).toBeVisible();
	await expect(tile).toHaveCount(1);
	await tile.getByRole("button", { name: "Remove notes.txt" }).click();
	await send.click();
	await expect(field).toHaveValue("");
	expect(chats).toEqual(["lunch at noon?", "newer text"]);
	// The mock server has no sharing routes for the shared agent.
	errors.length = 0;
	expect(sends).toEqual([]);
});
