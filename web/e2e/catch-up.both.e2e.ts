import { agentId, expect, test } from "./fixtures.ts";
import { expectNoHorizontalOverflow, isPhone } from "./helpers.ts";

test("Catch up shows recovery and missing history coverage", async ({
	page,
}) => {
	await page.route("**/api/v1/catch-up", (route) =>
		route.fulfill({
			json: {
				items: [],
				requests: [],
				coverage: { recovering: 2, unavailable: ["studio"] },
			},
		}),
	);
	await page.goto("/#/catch-up");
	await expect(
		page.getByText("Recovering missed results from 2 conversations…"),
	).toBeVisible();
	await expect(
		page.getByText("Some conversation history is unavailable on studio."),
	).toBeVisible();
	await expect(
		page.getByText("No unread results or pending requests."),
	).toHaveCount(0);
});

test("Catch up links verified child contributions and confirmed edits without diffs", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	const path = encodeURIComponent(id);
	const item = {
		id,
		at: 40,
		project: "Catch up project",
		machine: "studio",
		name: "Parent chat",
		text: "Finished the checks.",
		files: 1,
		event: "review-result",
		turnId: "review-prompt",
	};
	await page.route("**/api/v1/catch-up/turn?*", (route) =>
		route.fulfill({
			json: {
				item,
				events: [
					{
						id: item.turnId,
						ts: 10,
						role: "user",
						kind: "text",
						text: "Check the workspace.",
					},
					{
						id: "child-contribution",
						ts: 20,
						role: "assistant",
						kind: "text",
						text: "The child checked the build.",
						relatedChildKey: "a1explore",
					},
					{
						id: "recorded-file",
						ts: 30,
						role: "tool",
						kind: "tool_result",
						text: "Recorded file edit",
						tool: {
							name: "Edit",
							callId: "gone-call",
							done: true,
							detail: {
								edits: [{ path: "recorded-only.txt", status: "modified" }],
							},
						},
					},
					{
						id: "recorded-patch",
						ts: 35,
						role: "tool",
						kind: "tool_result",
						text: "Recorded diff",
						tool: {
							name: "Edit",
							callId: "patch-call",
							done: true,
							detail: {
								edits: [
									{
										path: "with-patch.txt",
										status: "modified",
										patch: "@@ -1 +1 @@\n-old\n+new",
									},
								],
							},
						},
					},
					{
						id: item.event,
						ts: 40,
						role: "assistant",
						kind: "text",
						text: item.text,
					},
				],
			},
		}),
	);
	await page.route(`**/api/v1/agents/${path}/subagents*`, (route) =>
		route.fulfill({
			json: {
				items: [
					{
						id: `${id}/sub:a1explore`,
						parentId: id,
						parentSubId: null,
						name: "Build reviewer",
						callId: null,
						harness: "claude",
						state: "done",
					},
				],
			},
		}),
	);
	await page.goto(`/#/catch-up/${path}?at=40`);
	await expect(
		page.getByRole("heading", { name: "Confirmed edits without a diff" }),
	).toBeVisible({ timeout: 15_000 });
	await expect(page.getByText(/recorded-only\.txt/)).toBeVisible();
	await expect(
		page.getByRole("button", { name: /with-patch\.txt/ }),
	).toBeVisible();
	await expect(
		page.getByRole("link", { name: "Open edit source" }),
	).toHaveAttribute("href", /event=recorded-file/);
	await expect(
		page.getByRole("link", { name: "Open contribution source" }),
	).toHaveAttribute("href", /event=child-contribution/);
	await expect(
		page.getByRole("button", { name: "Open Build reviewer" }),
	).toBeVisible();
});

test("marking a result read removes it on another device", async ({
	browser,
	page,
}) => {
	if (isPhone()) await page.setViewportSize({ width: 320, height: 680 });
	await page.goto("/#/catch-up");
	const results = page.getByRole("heading", { name: "Unread results" });
	await expect(results).toBeVisible();
	const first = page
		.locator(".catch-up li")
		.filter({ has: page.getByRole("button", { name: "Mark read" }) })
		.first();
	const id = await first.getAttribute("data-conversation");
	if (!id) throw new Error("Missing conversation ID");
	await expectNoHorizontalOverflow(page);
	const other = await browser.newContext();
	try {
		const second = await other.newPage();
		await second.goto(page.url());
		const same = second.locator(`li[data-conversation=${JSON.stringify(id)}]`);
		await expect(same.first()).toBeVisible();
		await first.getByRole("button", { name: "Mark read" }).click();
		await expect(same).toHaveCount(0, { timeout: 12000 });
	} finally {
		await other.close();
	}
});

test("Catch up reviews a pinned turn and restores the queue after a follow-up", async ({
	page,
}) => {
	if (isPhone()) await page.setViewportSize({ width: 320, height: 680 });
	const id = await agentId(page.request, "name=apparish-auth");
	const item = {
		id,
		at: 100,
		name: "Original chat",
		project: "Review project",
		machine: "studio",
		text: "The original result",
		files: 1,
		event: "review-result",
		turnId: "review-prompt",
	};
	const events = [
		{
			id: item.turnId,
			ts: 1,
			role: "user",
			kind: "text",
			text: "Update original.txt",
		},
		{
			id: "review-edit",
			ts: 2,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: {
				name: "Edit",
				callId: "review-edit",
				done: true,
				input: {
					file_path: "original.txt",
					old_string: "old text",
					new_string: "new text",
				},
			},
		},
		{
			id: "review-tool",
			ts: 3,
			role: "tool",
			kind: "tool_result",
			text: "Updated",
			tool: { name: "Edit", callId: "review-edit" },
		},
		{
			id: item.event,
			ts: 4,
			role: "assistant",
			kind: "text",
			text: item.text,
		},
	];
	let writes = 0;
	page.on("request", (req) => {
		if (
			req.method() === "POST" &&
			/\/api\/v1\/(send|catch-up\/read)$/.test(req.url())
		)
			writes++;
	});
	await page.route("**/api/v1/catch-up", (route) =>
		route.fulfill({
			json: {
				requests: [],
				items: [
					...Array.from({ length: 18 }, (_, i) => ({
						...item,
						id: `filler-${i}`,
						at: 200 - i,
						name: `Other chat ${i}`,
						project: "Another project",
						text: "Another result",
					})),
					item,
				],
			},
		}),
	);
	await page.route("**/api/v1/catch-up/turn?*", (route) => {
		const q = new URL(route.request().url()).searchParams;
		expect([q.get("id"), q.get("at")]).toEqual([id, "100"]);
		return route.fulfill({ json: { item, events } });
	});
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await page
		.getByRole("textbox", { name: "Message", exact: true })
		.last()
		.fill("Existing draft");
	await page
		.getByRole("textbox", { name: "Message", exact: true })
		.last()
		.blur();
	await page.goto("/#/catch-up");
	await expect(
		page.getByRole("heading", { name: "Review project", exact: true }),
	).toBeAttached();
	const row = page.locator('li[data-result="100"]').last();
	await row.getByRole("button", { name: "Review turn" }).click();
	await expect(
		page.getByText("The original result", { exact: true }).last(),
	).toBeVisible();
	await page.getByRole("button", { name: /original.txt/ }).click();
	await expect(page.getByText("new text", { exact: true })).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await page.getByRole("button", { name: "Back to Catch up" }).click();
	await expect(row).toBeInViewport();
	await row.getByRole("button", { name: "Review turn" }).click();
	await page.getByRole("button", { name: "Draft follow-up" }).click();
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }).last(),
	).toHaveValue(
		/^Existing draft\n\nFollowing up on this result:\n\n> The original result/,
	);
	await page.goBack();
	await expect(row).toBeInViewport();
	expect(writes).toBe(0);
});
