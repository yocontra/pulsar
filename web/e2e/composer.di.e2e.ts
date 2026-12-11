import { agentId, expect, test } from "./fixtures.ts";
import { apiGet, isPhone, openComposer, PNG, plusMenu } from "./helpers.ts";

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

test("IME composition waits before submit and Stop replaces Send while working", async ({
	page,
	request,
}) => {
	const composer = await openComposer(
		page,
		request,
		"name=codex@apparish status=busy",
	);
	const field = composer.locator(".composer-input");
	const stop = composer.getByRole("button", { name: "Stop turn" });
	await expect(stop).toBeVisible();
	await field.fill("完了");
	await expect(stop).toHaveCount(0);
	await field.evaluate((el) => {
		const f = (el as HTMLTextAreaElement).form!;
		f.dataset.submits = "0";
		f.addEventListener("submit", () => {
			f.dataset.submits = String(Number(f.dataset.submits) + 1);
		});
	});
	await field.dispatchEvent("compositionstart", { data: "完" });
	await field.press("Control+Enter");
	await expect(composer.locator("form")).toHaveAttribute("data-submits", "0");
	await field.dispatchEvent("compositionend", { data: "完了" });
	const sent = page.waitForRequest("**/api/v1/send");
	await field.press("Control+Enter");
	expect((await sent).postDataJSON().body).toBe("完了");
	await expect(stop).toBeVisible();
});

test("attach, send, @ mention chip, draft persistence, and direct-child file actions", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const home = await agentId(request, "name=apparish-auth");
	const other = await agentId(request, "name=codex@apparish");
	const composer = await openComposer(page, request, "name=apparish-auth");
	const shown = page.locator(".composer:visible").last();
	const field = shown.getByRole("textbox", { name: "Message" });
	if (phone) {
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
	const text = "Review @web/src/components/Composer.tsx ";
	await expect(field).toHaveValue(text);
	await expect(shown.locator(".mention-chip")).toContainText("Composer.tsx");

	await page.evaluate(
		(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
		other,
	);
	await expect(field).toHaveValue("");
	await page.evaluate(
		(id) => (location.hash = `#/a/${encodeURIComponent(id)}`),
		home,
	);
	await expect(field).toHaveValue(text);
	await page.reload();
	await expect(tiles).toHaveCount(2);

	const sent = page.waitForResponse(
		(r) =>
			r.request().method() === "POST" &&
			new URL(r.url()).pathname === "/api/v1/send",
	);
	await shown.getByRole("button", { name: /^(?:Send|Queue message)$/ }).click();
	const r = await sent;
	expect(r.request().postDataJSON()).toMatchObject({
		ids: [home],
		imageRefs: [expect.stringMatching(/^[A-Za-z0-9_-]{24}$/)],
	});
	await expect(
		page
			.locator(".ds-turn--user")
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
	await expect(page.locator('[data-messaging="parent"]')).toBeVisible();
	await expect(
		page.locator("[data-subagent-page]").last().getByTestId("attach-files"),
	).toHaveCount(0);
});

test("phone + menu priority OR desktop paste, drag-drop, preview, and unproven upload prompt", async ({
	page,
	request,
}) => {
	const composer = await openComposer(page, request, "name=apparish-auth");
	if (isPhone()) {
		const trigger = composer.getByRole("button", { name: /^Message options/ });
		await trigger.focus();
		await page.keyboard.press("Enter");
		await expect(
			page
				.getByRole("menu", { name: "Message options" })
				.getByRole("menuitem")
				.first(),
		).toBeFocused();
		await page.keyboard.press("Escape");
		await (await plusMenu(page, composer))
			.getByRole("menuitem", { name: "Don't wake" })
			.click();
		await expect(
			composer.getByRole("button", { name: /^Message options: Don't wake/ }),
		).toBeVisible();
		return;
	}
	const tiles = composer.getByTestId("attachment");
	const png = {
		name: "image.png",
		type: "image/png",
		b64: PNG.toString("base64"),
	};
	await page.evaluate(dispatch, { kind: "paste", files: [png] });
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
	await expect(tiles).toHaveCount(3);
	await composer.getByRole("button", { name: "Preview image.png" }).click();
	await page
		.getByRole("dialog", { name: "image.png" })
		.getByRole("button", { name: "Close preview" })
		.click();

	await page.addInitScript(() => {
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
	await expect(page.getByRole("dialog", { name: "Prove Human" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(c2.getByTestId("attachment")).toHaveCount(0);
});
