import { agentId, expect, test } from "./fixtures.ts";
import { expectNoHorizontalOverflow, expectToast } from "./helpers.ts";

test("Catch up recovery banner, child/edit contributions, cross-tab mark-read, and follow-up draft", async ({
	browser,
	screen,
	request,
}) => {
	test.setTimeout(90_000);
	await browser.route("**/api/v1/catch-up", (r) =>
		r.fulfill({
			json: {
				items: [],
				requests: [],
				coverage: { recovering: 2, unavailable: ["studio"] },
			},
		}),
	);
	await browser.goto("/#/catch-up");
	await expect(
		screen.getByText("Recovering missed updates from 2 conversations…"),
	).toBeVisible();
	await expect(
		screen.getByText("Some conversation history is unavailable on studio."),
	).toBeVisible();

	const id = await agentId(request, "name=apparish-auth");
	const path = encodeURIComponent(id);
	const item = {
		id,
		at: 100,
		project: "Catch up project",
		machine: "studio",
		name: "Parent chat",
		text: "Finished the checks.",
		files: 1,
		event: "review-result",
		turnId: "review-prompt",
	};
	const events = [
		{ id: "review-prompt", ts: 10, role: "user", kind: "text", text: "Check." },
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
				detail: { edits: [{ path: "recorded-only.txt", status: "modified" }] },
			},
		},
		{
			id: "review-edit",
			ts: 35,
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
			ts: 38,
			role: "tool",
			kind: "tool_result",
			text: "Updated",
			tool: { name: "Edit", callId: "review-edit" },
		},
		{
			id: "review-result",
			ts: 40,
			role: "assistant",
			kind: "text",
			text: "Finished the checks.",
		},
	];
	await browser.route("**/api/v1/catch-up/turn?*", (r) =>
		r.fulfill({ json: { item, events } as never }),
	);
	await browser.route(`**/api/v1/agents/${path}/subagents*`, (r) =>
		r.fulfill({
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
	await browser.goto(`/#/catch-up/${path}?at=100`);
	await expect(
		screen.getByRole("heading", { name: "Confirmed edits without a diff" }),
	).toBeVisible({ timeout: 15_000 });
	await expect(screen.getByText(/recorded-only\.txt/)).toBeVisible();
	await expect(
		screen.getByRole("link", { name: "Open edit source" }),
	).toHaveAttribute("href", /event=recorded-file/);
	await expect(
		screen.getByRole("link", { name: "Open contribution source" }),
	).toHaveAttribute("href", /event=child-contribution/);
	await expect(
		screen.getByRole("button", { name: "Open Build reviewer" }),
	).toBeVisible();
	await screen.getByRole("button", { name: /original.txt/ }).click();
	await expect(screen.getByText("new text")).toBeVisible();
	await browser.unroute("**/api/v1/catch-up");
	await browser.unroute("**/api/v1/catch-up/turn?*");

	await browser.goto("/#/catch-up");
	const firstRow = browser
		.locator(".catch-up li")
		.filter({ hasText: "Mark read" })
		.first();
	const markId = (await firstRow.getAttribute("data-conversation"))!;
	await expectNoHorizontalOverflow(browser);
	const first = browser.tabs()[0]!;
	const url = await browser.url();
	const second = await browser.newTab();
	await browser.goto(url);
	const same = browser.locator(
		`li[data-conversation=${JSON.stringify(markId)}]`,
	);
	await expect(same.first()).toBeVisible();
	await first.activate();
	await firstRow.getByRole("button", { name: "Mark read" }).click();
	await second.activate();
	await expect(same).toHaveCount(0, { timeout: 12_000 });
	await second.close();

	let writes = 0;
	await browser.route("**/api/v1/**", async (r) => {
		if (
			r.request.method === "POST" &&
			/\/api\/v1\/(send|catch-up\/read)$/.test(r.request.url)
		)
			writes++;
		await r.continue();
	});
	await browser.route("**/api/v1/catch-up", (r) =>
		r.fulfill({ json: { requests: [], items: [item] } }),
	);
	await browser.goto(`/#/a/${path}`);
	await screen
		.getByRole("textbox", { name: "Message" })
		.last()
		.fill("Existing draft");
	await browser.goto("/#/catch-up");
	await browser.locator('li[data-result="100"] .cu-result').last().click();
	await screen.getByRole("button", { name: "Draft follow-up" }).click();
	await expect(
		screen.getByRole("textbox", { name: "Message" }).last(),
	).toHaveValue(
		/^Existing draft\n\nFollowing up on this result:\n\n> Finished the checks\./,
	);
	expect(writes).toBe(0);
});

test("Mark read offers Undo, and Undo brings the update back", async ({
	browser,
}) => {
	await browser.goto("/#/catch-up");
	const first = browser
		.locator(".catch-up li")
		.filter({ hasText: "Mark read" })
		.first();
	const id = (await first.getAttribute("data-conversation"))!;
	const rows = browser.locator(`li[data-conversation=${JSON.stringify(id)}]`);
	await first.getByRole("button", { name: "Mark read" }).click();
	await expect(rows).toHaveCount(0);
	const toast = await expectToast(browser, "Update marked read");
	await expectNoHorizontalOverflow(browser);
	await toast.getByRole("button", { name: "Undo" }).click();
	await expect(rows.first()).toBeVisible();
	await expect(
		rows.first().getByRole("button", { name: "Mark read" }),
	).toBeVisible();
});
