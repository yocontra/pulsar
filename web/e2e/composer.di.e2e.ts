import { agentId, expect, test } from "./fixtures.ts";
import {
	apiGet,
	isPhone,
	mockPost,
	mockRealtime,
	openComposer,
	PNG,
	plusMenu,
} from "./helpers.ts";

/**
 * Composer attachments, the `@` file menu and Stop (features/composer):
 * pick, paste and drop files, tiles with progress and Retry, the bubble's
 * chips, `@` mentions as chips, and Stop in place of Send.
 */

test("the composer waits for IME composition to finish before keyboard submit", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.fill("完了");
	await expect(composer.locator('button[type="submit"]')).toBeEnabled();
	await field.evaluate((element) => {
		const form = (element as HTMLTextAreaElement).form!;
		form.dataset.submits = "0";
		form.addEventListener("submit", () => {
			form.dataset.submits = String(Number(form.dataset.submits) + 1);
		});
	});
	await field.dispatchEvent("compositionstart", { data: "完" });
	await field.press("Control+Enter");
	await expect(composer.locator("form")).toHaveAttribute("data-submits", "0");
	await field.dispatchEvent("compositionend", { data: "完了" });
	const delivered = page.waitForRequest("**/api/v1/send");
	await field.press("Control+Enter");
	expect((await delivered).postDataJSON().body).toBe("完了");
	await expect(composer.locator("form")).toHaveAttribute("data-submits", "1");
});

test("direct-child file actions stay separate from the parent", async ({
	page,
	request,
}) => {
	await openComposer(page, request, "name=apparish-auth");
	const fallbackParent = await agentId(request, "name=apparish-auth");
	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	const parent = items.find((row) => row.subagents?.total);
	expect(parent).toBeDefined();
	const child = `${parent!.id}/sub:ses_mockkid`;
	await page.goto(`/#/s/${encodeURIComponent(child)}`);
	const view = page.locator("[data-subagent-page]").last();
	await expect(page.locator('[data-messaging="direct"]')).toBeVisible();
	const composer = view.locator(".composer");
	const field = composer.locator(".composer-input");
	const requestTo = (suffix: string, method: string) =>
		page.waitForRequest(
			(r) =>
				r.method() === method &&
				decodeURIComponent(new URL(r.url()).pathname) ===
					`/api/v1/agents/${child}${suffix}`,
		);
	const searched = requestTo("/files", "GET");
	await field.pressSequentially("@composer");
	await searched;
	await page.getByRole("option", { name: /Composer.tsx/ }).click();
	await expect(field).toHaveValue(/@web\/src\/components\/Composer.tsx /);
	const opened = requestTo("/attachments", "POST");
	const bytes = page.waitForRequest(
		(r) =>
			r.method() === "PUT" &&
			decodeURIComponent(new URL(r.url()).pathname).startsWith(
				`/api/v1/agents/${child}/attachments/`,
			),
	);
	await composer.getByTestId("attach-files").setInputFiles({
		name: "child-note.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("for the exact child"),
	});
	await opened;
	await bytes;
	await expect(composer.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"done",
	);
	const send = page.waitForRequest((r) => r.url().endsWith("/api/v1/send"));
	await composer
		.getByRole("button", { name: /^(?:Send|Queue message)$/ })
		.click();
	expect((await send).postDataJSON()).toMatchObject({
		ids: [child],
		body: expect.stringContaining("child-note.txt"),
	});
	await page.goto(
		`/#/s/${encodeURIComponent(`${fallbackParent}/sub:a1explore`)}`,
	);
	await expect(page.locator('[data-messaging="parent"]')).toBeVisible();
	await expect(view.locator(".composer-input")).toHaveValue("");
	await expect(view.getByTestId("attach-files")).toHaveCount(0);
});

test("an inbox-only conversation has no wake notice above the input", async ({
	page,
	request,
}) => {
	const selector = "name=apparish-auth";
	const id = await agentId(request, selector);
	await page.route(
		(url) => decodeURIComponent(url.pathname) === `/api/v1/agents/${id}`,
		async (route) => {
			const response = await route.fetch();
			const row = await response.json();
			await route.fulfill({
				response,
				json: {
					...row,
					harness: "antigravity",
					wake: "inbox-only",
					capabilities: {
						...row.capabilities,
						surface: "attached",
						wake: false,
					},
				},
			});
		},
	);
	const composer = await openComposer(page, request, selector);
	await expect(
		composer.getByText(/Won.t wake it|Inbox only\.|enable wake/),
	).toHaveCount(0);
});

test("attach from the picker, send, and the bubble shows the files", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const composer = await openComposer(page, request, "name=apparish-auth");
	if (phone) {
		const menu = await plusMenu(page, composer);
		await expect(
			menu.getByRole("menuitem", { name: "Photo Library" }),
		).toBeVisible();
		const chooser = page.waitForEvent("filechooser");
		await menu.getByRole("menuitem", { name: "Choose Files" }).click();
		expect((await chooser).isMultiple()).toBe(true);
		await expect(menu).toBeHidden();
	} else
		await expect(
			composer.getByRole("button", { name: "Attach files" }),
		).toHaveAttribute("title", "Attach files");
	await composer.getByTestId("attach-files").setInputFiles([
		{
			name: "notes.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("hello\n"),
		},
		{ name: "shot.png", mimeType: "image/png", buffer: PNG },
	]);
	const tiles = composer.getByTestId("attachment");
	await expect(tiles).toHaveCount(2);
	await expect(tiles.nth(0)).toHaveAttribute("data-state", "done");
	await expect(tiles.nth(1)).toHaveAttribute("data-state", "done");
	await expect(tiles.nth(1).locator("img")).toBeVisible();
	await expect(
		composer.getByText(
			"The agent opens attached images from their file paths.",
		),
	).toBeVisible();
	const send = composer.getByRole("button", {
		name: /^(?:Send|Queue message)$/,
	});
	await expect(send).toBeEnabled();
	await composer.locator(".composer-input").fill("Look at these");
	await send.click();
	await expect(tiles).toHaveCount(0);
	const bubble = page.locator(".ds-turn--user").filter({
		has: page.getByText("Look at these", { exact: true }),
	});
	const files = bubble.getByRole("list", { name: "Attachments" });
	await expect(files).toContainText("notes.txt");
	await expect(files.locator("img")).toHaveAttribute("alt", "shot.png");
	await expect(bubble).not.toContainText("Attached:");
});

test("limits, a failed upload's Retry, and removing a file", async ({
	page,
	request,
	errors,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const input = composer.getByTestId("attach-files");
	await input.setInputFiles([
		{ name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) },
	]);
	await expect(
		page.getByText("'empty.txt' is empty or could not be read."),
	).toBeVisible();
	await input.setInputFiles(
		Array.from({ length: 11 }, (_, i) => ({
			name: `f${i}.txt`,
			mimeType: "text/plain",
			buffer: Buffer.from(`file ${i}`),
		})),
	);
	await expect(
		page.getByText("You can attach up to 10 files per message."),
	).toBeVisible();
	const tiles = composer.getByTestId("attachment");
	await expect(tiles).toHaveCount(10);
	for (let i = 9; i >= 0; i--)
		await composer.getByRole("button", { name: `Remove f${i}.txt` }).click();
	await expect(tiles).toHaveCount(0);

	await input.setInputFiles([
		{
			name: "flaky.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("12345678"),
		},
	]);
	await expect(tiles.first()).toHaveAttribute("data-state", "failed");
	const send = composer.getByRole("button", {
		name: /^(?:Send|Queue message)$/,
	});
	await composer.locator(".composer-input").fill("with a file");
	await expect(send).toBeDisabled();
	await expect(send).toHaveAttribute(
		"title",
		"Remove or retry the file that failed",
	);
	const status = page.waitForRequest(
		(r) => r.method() === "GET" && r.url().includes("/attachments/"),
	);
	const remaining = page.waitForRequest(
		(r) => r.method() === "PUT" && r.url().includes("/attachments/"),
	);
	await composer.getByRole("button", { name: /^Retry flaky\.txt/ }).click();
	const [confirmed, resumed] = await Promise.all([status, remaining]);
	expect(resumed.url()).toBe(confirmed.url());
	expect(resumed.headers()["upload-offset"]).toBe("4");
	await expect(tiles.first()).toHaveAttribute("data-state", "done");
	await expect(send).toBeEnabled();
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 503/.test(e)),
	);
});

test("retry recovers a saved attachment when its response was lost", async ({
	page,
	request,
	errors,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	let writes = 0;
	let checks = 0;
	page.on("request", (req) => {
		if (!/\/attachments\/[^/]+\/\d+$/.test(req.url())) return;
		if (req.method() === "GET") checks++;
		if (req.method() === "PUT") writes++;
	});
	await composer.getByTestId("attach-files").setInputFiles([
		{
			name: "lost-response.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("saved once"),
		},
	]);
	const tile = composer.getByTestId("attachment");
	await expect(tile).toHaveAttribute("data-state", "failed");
	await composer
		.getByRole("button", { name: /^Retry lost-response\.txt/ })
		.click();
	await expect(tile).toHaveAttribute("data-state", "done");
	expect(checks).toBe(1);
	expect(writes).toBe(1);
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 503/.test(e)),
	);
});

test("@ opens the file menu; a pick is a chip that deletes as one", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	await field.click();
	await field.pressSequentially("see @composer");
	const menu = page.getByRole("listbox", { name: "Files" });
	await expect(menu).toBeVisible();
	await expect(menu.getByRole("option").first()).toContainText("Composer.tsx");
	await expect(menu.getByRole("option").first()).toContainText(
		"web/src/components",
	);
	await field.press("Enter");
	await expect(menu).toHaveCount(0);
	await expect(field).toHaveValue("see @web/src/components/Composer.tsx ");
	await expect(composer.locator(".mention-chip")).toContainText("Composer.tsx");
	await field.press("Backspace");
	await expect(field).toHaveValue("see ");
	await expect(composer.locator(".mention-chip")).toHaveCount(0);
	await field.pressSequentially("@zzzq");
	await expect(menu).toContainText("No matching files or folders.");
	await field.press("Escape");
	await expect(menu).toHaveCount(0);
});

test("a draft, mention and uploaded file stay in their chat after navigation and reload", async ({
	page,
	request,
}) => {
	const selector = "name=apparish-auth";
	const home = await agentId(request, selector);
	const other = await agentId(request, "name=codex@apparish");
	const composer = await openComposer(page, request, selector);
	const shown = page.locator(".composer:visible").last();
	const field = shown.getByRole("textbox", { name: "Message" });
	await composer.getByTestId("attach-files").setInputFiles({
		name: "draft-image.png",
		mimeType: "image/png",
		buffer: PNG,
	});
	await expect(composer.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"done",
	);
	await field.click();
	await field.pressSequentially("Review @composer");
	await expect(
		page.getByRole("listbox", { name: "Files" }).getByRole("option").first(),
	).toContainText("Composer.tsx");
	await field.press("Enter");
	const text = "Review @web/src/components/Composer.tsx ";
	await expect(field).toHaveValue(text);

	const go = async (id: string) =>
		page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, id);
	await go(other);
	await expect(field).toHaveValue("");
	await expect(shown.getByTestId("attachment")).toHaveCount(0);
	await go(home);
	await expect(field).toHaveValue(text);
	await page.reload();
	await expect(field).toHaveValue(text);
	await expect(shown.locator(".mention-chip")).toContainText("Composer.tsx");
	await expect(shown.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"done",
	);
	await expect(shown.getByTestId("attachment")).toContainText(
		"draft-image.png",
	);

	const sent = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			new URL(r.url()).pathname === "/api/v1/send",
	);
	await shown.getByRole("button", { name: /^(?:Send|Queue message)$/ }).click();
	const r = await sent;
	expect(r.ok()).toBe(true);
	expect(r.request().postDataJSON()).toMatchObject({
		ids: [home],
		imageRefs: [expect.stringMatching(/^[A-Za-z0-9_-]{24}$/)],
	});
	expect(r.request().postDataJSON().body).toContain("draft-image.png");
	await expect(field).toHaveValue("");
	await expect
		.poll(() =>
			page.evaluate(
				(id) =>
					Object.keys(sessionStorage).some(
						(key) =>
							key.startsWith("pulsar:draft:") &&
							key.includes(JSON.stringify(id)),
					),
				home,
			),
		)
		.toBe(false);
	await page.reload();
	await expect(field).toHaveValue("");
	await expect(shown.getByTestId("attachment")).toHaveCount(0);
});

test("an upload finishes while its draft is out of view", async ({
	page,
	request,
}) => {
	const selector = "name=apparish-auth";
	const id = await agentId(request, selector);
	const other = await agentId(request, "name=codex@apparish");
	const composer = await openComposer(page, request, selector);
	const shown = page.locator(".composer:visible").last();
	await page.evaluate(() => {
		const send = XMLHttpRequest.prototype.send;
		XMLHttpRequest.prototype.send = function (body) {
			if (!(body instanceof Blob)) return send.call(this, body);
			XMLHttpRequest.prototype.send = send;
			document.documentElement.dataset.uploadHeld = "true";
			window.addEventListener(
				"release-test-upload",
				() => send.call(this, body),
				{ once: true },
			);
		};
	});
	await shown.locator(".composer-input").fill("Review the attachment");
	await composer.getByTestId("attach-files").setInputFiles({
		name: "upload-in-progress.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("review me"),
	});
	await expect(page.locator("html")).toHaveAttribute(
		"data-upload-held",
		"true",
	);
	try {
		for (const target of [other, id]) {
			await page.evaluate((target) => {
				location.hash = `#/a/${encodeURIComponent(target)}`;
			}, target);
			await expect(shown.locator(".composer-input")).toHaveValue(
				target === other ? "" : "Review the attachment",
			);
		}
		await expect(shown.getByTestId("attachment")).toHaveAttribute(
			"data-state",
			"uploading",
		);
		await expect(
			shown.getByRole("button", { name: /^(?:Send|Queue message)$/ }),
		).toBeDisabled();
	} finally {
		await page.evaluate(() =>
			window.dispatchEvent(new Event("release-test-upload")),
		);
	}
	await expect(shown.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"done",
	);
});

test("retrying an image from its delivery note preserves the upload", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	await composer
		.getByTestId("attach-files")
		.setInputFiles({ name: "retry.png", mimeType: "image/png", buffer: PNG });
	await expect(composer.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"done",
	);
	await composer
		.getByRole("textbox", { name: "Message" })
		.fill("Review this image");
	const nextSend = () =>
		page.waitForResponse(
			(r) =>
				r.request().method() === "POST" &&
				new URL(r.url()).pathname === "/api/v1/send",
		);
	const sending = nextSend();
	await composer
		.getByRole("button", { name: /^(?:Send|Queue message)$/ })
		.click();
	const original = await sending;
	const { messageId } = await original.json();
	const note = page.locator(".ds-delivery").last();
	await expect(note).toBeVisible();
	await mockRealtime(request, {
		action: "receipt",
		messageId,
		state: "failed",
	});
	const retrying = nextSend();
	await note.getByRole("button", { name: "Retry", exact: true }).click();
	const retry = await retrying;
	expect(retry.ok()).toBe(true);
	const refs = original.request().postDataJSON().imageRefs;
	expect(refs).toHaveLength(1);
	expect(retry.request().postDataJSON().imageRefs).toEqual(refs);
});

test("Stop replaces Send while the agent works and the draft is empty", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const composer = await openComposer(
		page,
		request,
		"name=codex@apparish status=busy",
	);
	const stop = composer.getByRole("button", { name: "Stop turn" });
	await expect(stop).toBeVisible();
	await expect(
		composer.getByRole("button", { name: /^(?:Send|Queue message)$/ }),
	).toHaveCount(0);
	await composer.locator(".composer-input").fill("wait");
	await expect(stop).toHaveCount(0);
	await expect(
		composer.getByRole("button", { name: /^(?:Send|Queue message)$/ }),
	).toBeVisible();
	await composer.locator(".composer-input").fill("");
	await stop.click();
	if (phone)
		await expect(page.getByText("Stop codex@apparish's turn?")).toBeVisible();
	else
		await expect(
			page.getByRole("alertdialog").getByText("Stop codex@apparish?"),
		).toBeVisible();
	if (phone) await page.clock.install();
	const held = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const detail = "The session is finishing its current tool call.";
	await page.route("**/api/v1/agents/*/stop", async (route) => {
		waiting.resolve();
		await held.promise;
		await route.fulfill({
			json: {
				result: "pending",
				agentId: "codex:test",
				via: "extension",
				detail,
			},
		});
	});
	try {
		await page
			.getByRole("button", {
				name: phone ? "Stop Turn" : "Stop this turn",
				exact: true,
			})
			.click();
		await waiting.promise;
		if (phone) {
			await expect(
				page.getByText("Stopping codex@apparish's turn…", { exact: true }),
			).toBeVisible();
			await page.clock.fastForward(5000);
			await expect(
				page.getByText("Stopping codex@apparish's turn…", { exact: true }),
			).toBeVisible();
		}
	} finally {
		held.resolve();
	}
	await expect(
		page.getByText(`codex@apparish: ${detail}`, { exact: true }),
	).toBeVisible();
	await expect(stop).toBeVisible();
});

test("the composer menu supports keyboard navigation and Escape", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const trigger = composer.getByRole("button", { name: /^Message options/ });
	await trigger.focus();
	await page.keyboard.press("Enter");
	const menu = page.getByRole("menu", { name: "Message options" });
	const items = menu.getByRole("menuitem");
	await expect(items.first()).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(items.nth(1)).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	await expect(trigger).toBeFocused();
});

test("the row is +, the field and the mic; + holds the rest", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const field = composer.locator(".composer-input");
	const dock = composer.locator(".m-prompt");
	await expect(
		composer.getByRole("button", { name: "Attach files" }),
	).toHaveCount(0);
	await expect(composer.getByRole("button", { name: "Commands" })).toHaveCount(
		0,
	);
	const [f, d] = await Promise.all([field.boundingBox(), dock.boundingBox()]);
	expect(f!.width).toBeGreaterThan(d!.width * 0.6);
	let menu = await plusMenu(page, composer);
	await menu.getByRole("menuitem", { name: "Don't wake" }).click();
	await expect(
		composer.getByRole("button", { name: /^Message options: Don't wake/ }),
	).toBeVisible();
	menu = await plusMenu(page, composer);
	await menu.getByRole("menuitem", { name: "Next turn" }).click();
	await expect(
		composer.getByRole("button", { name: "Message options", exact: true }),
	).toBeVisible();
});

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

test("paste an image or long text; drop files on the composer", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const tiles = composer.getByTestId("attachment");
	const png = {
		name: "image.png",
		type: "image/png",
		b64: PNG.toString("base64"),
	};
	await page.evaluate(dispatch, { kind: "paste", files: [png] });
	await expect(tiles).toHaveCount(1);
	await expect(tiles.first()).toHaveAttribute("data-state", "done");
	await page.evaluate(dispatch, {
		kind: "paste",
		files: [],
		text: "x".repeat(40 * 1024),
	});
	await expect(
		page.getByText(/^Large paste attached as Pasted text/),
	).toBeVisible();
	await expect(tiles).toHaveCount(2);
	await expect(tiles.nth(1)).toContainText(".txt");
	await page.evaluate(dispatch, { kind: "dragenter", files: [png] });
	await expect(composer.getByText("Drop files to attach")).toBeVisible();
	await page.evaluate(dispatch, {
		kind: "drop",
		files: [{ name: "dropped.md", type: "text/markdown", text: "# hi" }],
	});
	await expect(composer.getByText("Drop files to attach")).toHaveCount(0);
	await expect(tiles).toHaveCount(3);
	await expect(tiles.nth(2)).toContainText("dropped.md");
	await composer.getByRole("button", { name: "Preview image.png" }).click();
	const zoom = page.getByRole("dialog", { name: "image.png" });
	await expect(zoom).toBeVisible();
	await zoom.getByRole("button", { name: "Close preview" }).click();
	await expect(zoom).toHaveCount(0);
});

test("without a passkey session, Prove Human comes first; closing it drops the files", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	await page.addInitScript(() => {
		(window as { __pulsarE2E?: object }).__pulsarE2E = {};
	});
	await page.goto("/");
	const id = await agentId(request, "name=apparish-auth");
	await page.evaluate((id) => {
		location.hash = `#/a/${encodeURIComponent(id)}`;
	}, id);
	const composer = page.locator(".composer").last();
	await composer
		.getByTestId("attach-files")
		.setInputFiles([
			{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") },
		]);
	const sheet = page.getByRole("dialog", { name: "Prove Human" });
	await expect(sheet).toBeVisible();
	await expect(composer.getByTestId("attachment")).toHaveAttribute(
		"data-state",
		"preparing",
	);
	await page.keyboard.press("Escape");
	await expect(sheet).toHaveCount(0);
	await expect(composer.getByTestId("attachment")).toHaveCount(0);
});

test("removing a file while it uploads cancels its upload", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const composer = await openComposer(page, request, "name=apparish-auth");
	await mockPost(request, "faults", {
		rules: [{ method: "PUT", path: "/agents/", beforeMs: 4000 }],
	});
	const aborted = page.waitForEvent(
		"requestfailed",
		(r) => r.method() === "PUT" && r.url().includes("/attachments/"),
	);
	let finished = false;
	page.on("requestfinished", (r) => {
		if (r.method() === "PUT" && r.url().includes("/attachments/"))
			finished = true;
	});
	await composer
		.getByTestId("attach-files")
		.setInputFiles([
			{ name: "slow.txt", mimeType: "text/plain", buffer: Buffer.from("slow") },
		]);
	const tile = composer.getByTestId("attachment");
	await expect(tile).toHaveAttribute("data-state", "uploading");
	await composer.getByRole("button", { name: "Remove slow.txt" }).click();
	await aborted;
	await expect(tile).toHaveCount(0);
	expect(finished).toBe(false);
	await mockPost(request, "faults", {});
});
