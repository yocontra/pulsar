import { agentId, expect, test } from "./fixtures.ts";
import { expectNoHorizontalOverflow, isPhone } from "./helpers.ts";

test("Catch up recovery banner, child/edit contributions, cross-context mark-read, and follow-up draft", async ({
	browser,
	page,
	request,
}) => {
	await page.route("**/api/v1/catch-up", (r) =>
		r.fulfill({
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

	const [id, dest] = [
		await agentId(request, "name=apparish-auth"),
		await agentId(request, "name=codex@apparish"),
	];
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
		{ id: item.turnId, ts: 10, role: "user", kind: "text", text: "Check." },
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
			id: item.event,
			ts: 40,
			role: "assistant",
			kind: "text",
			text: item.text,
		},
	];
	await page.route("**/api/v1/catch-up/turn?*", (r) =>
		r.fulfill({ json: { item, events } }),
	);
	await page.route(`**/api/v1/agents/${path}/subagents*`, (r) =>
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
	await page.goto(`/#/catch-up/${path}?at=100`);
	await expect(
		page.getByRole("heading", { name: "Confirmed edits without a diff" }),
	).toBeVisible({ timeout: 15_000 });
	await expect(page.getByText(/recorded-only\.txt/)).toBeVisible();
	await expect(
		page.getByRole("link", { name: "Open edit source" }),
	).toHaveAttribute("href", /event=recorded-file/);
	await expect(
		page.getByRole("link", { name: "Open contribution source" }),
	).toHaveAttribute("href", /event=child-contribution/);
	await expect(
		page.getByRole("button", { name: "Open Build reviewer" }),
	).toBeVisible();
	await page.getByRole("button", { name: /original.txt/ }).click();
	await expect(page.getByText("new text", { exact: true })).toBeVisible();
	if (isPhone()) {
		await page.getByRole("button", { name: "Quote lines" }).click();
		const firstLine = page.getByRole("spinbutton", {
			name: "First review line",
		});
		await firstLine.fill((await firstLine.getAttribute("max"))!);
		await page.getByRole("button", { name: "Add to handoff" }).click();
		const draft = page.getByRole("textbox", {
			name: "Review and edit the handoff",
		});
		await expect(draft).toHaveValue(/\+new text/);
		await page.getByLabel("Existing destination").selectOption(dest);
		await page.getByRole("button", { name: "Send reviewed handoff" }).click();
		await expect(
			page.getByRole("link", { name: "Open destination conversation" }),
		).toBeVisible();
	}
	await page.unroute("**/api/v1/catch-up*");

	if (isPhone()) await page.setViewportSize({ width: 320, height: 680 });
	await page.goto("/#/catch-up");
	const first = page
		.locator(".catch-up li")
		.filter({ has: page.getByRole("button", { name: "Mark read" }) })
		.first();
	const markId = (await first.getAttribute("data-conversation"))!;
	await expectNoHorizontalOverflow(page);
	const other = await browser.newContext();
	try {
		const second = await other.newPage();
		await second.goto(page.url());
		const same = second.locator(
			`li[data-conversation=${JSON.stringify(markId)}]`,
		);
		await expect(same.first()).toBeVisible();
		await first.getByRole("button", { name: "Mark read" }).click();
		await expect(same).toHaveCount(0, { timeout: 12_000 });
	} finally {
		await other.close();
	}

	let writes = 0;
	page.on("request", (req) => {
		if (
			req.method() === "POST" &&
			/\/api\/v1\/(send|catch-up\/read)$/.test(req.url())
		)
			writes++;
	});
	await page.route("**/api/v1/catch-up", (r) =>
		r.fulfill({ json: { requests: [], items: [item] } }),
	);
	await page.goto(`/#/a/${path}`);
	await page
		.getByRole("textbox", { name: "Message", exact: true })
		.last()
		.fill("Existing draft");
	await page.goto("/#/catch-up");
	await page
		.locator('li[data-result="100"]')
		.last()
		.getByRole("button", { name: "Review turn" })
		.click();
	await page.getByRole("button", { name: "Draft follow-up" }).click();
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }).last(),
	).toHaveValue(
		/^Existing draft\n\nFollowing up on this result:\n\n> Finished the checks\./,
	);
	expect(writes).toBe(0);
});
