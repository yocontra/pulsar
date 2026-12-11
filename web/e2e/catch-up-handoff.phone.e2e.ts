import type { TranscriptEvent } from "../src/api/types.ts";
import { agentId, expect, localhostBase, test } from "./fixtures.ts";

test("phone reviews a historical diff, recovers a lost handoff, and returns to Catch up", async ({
	page,
	request,
	errors,
}) => {
	test.setTimeout(60_000);
	await page.setViewportSize({ width: 320, height: 680 });
	const source = await agentId(request, "name=apparish-auth");
	const destination = await agentId(request, "name=codex@apparish");
	const item = {
		id: source,
		at: 100,
		name: "Billing review",
		project: "Release checks",
		machine: "studio",
		text: "The pinned review is ready.",
		files: 1,
		event: "pinned-result",
		turnId: "pinned-request",
	};
	const line = "return historicalCheckoutProof;";
	const events: TranscriptEvent[] = [
		{
			id: item.turnId,
			ts: 1,
			role: "user",
			kind: "text",
			text: "Review checkout.",
		},
		{
			id: "pinned-edit",
			ts: 2,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: {
				name: "Edit",
				callId: "pinned-edit",
				done: true,
				input: {
					file_path: "src/checkout.ts",
					old_string: "return old;",
					new_string: line,
				},
			},
		},
		{
			id: "pinned-edit-result",
			ts: 3,
			role: "tool",
			kind: "tool_result",
			text: "Updated",
			tool: { name: "Edit", callId: "pinned-edit" },
		},
		{ id: item.event, ts: 4, role: "assistant", kind: "text", text: item.text },
	];
	let markedRead = false;
	await page.route("**/api/v1/catch-up/read", (r) => {
		const b = r.request().postDataJSON();
		markedRead ||= b.id === item.id && b.at === item.at;
		return r.fulfill({ json: { ok: true } });
	});
	await page.route("**/api/v1/catch-up", (r) =>
		r.fulfill({
			json: {
				items: [
					...Array.from({ length: 14 }, (_, i) => ({
						...item,
						id: `other-chat-${i}`,
						name: `Other review ${i}`,
						text: "Another unread result.",
						at: 200 - i,
					})),
					...(markedRead ? [] : [item]),
				],
				requests: [],
			},
		}),
	);
	await page.route("**/api/v1/catch-up/turn?*", (r) =>
		r.fulfill({ json: { item, events } }),
	);
	await page.route(
		`**/api/v1/agents/${encodeURIComponent(source)}/transcript*`,
		(r) =>
			r.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						...events,
						{
							id: "newer-reply",
							ts: 6,
							role: "assistant",
							kind: "text",
							text: "A newer unrelated result.",
						},
					],
				},
			}),
	);
	const sends: { body: string; clientId: string; ids: string[] }[] = [];
	const accepted: string[] = [];
	await page.route("**/api/v1/send", async (route) => {
		sends.push(route.request().postDataJSON());
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		accepted.push(
			((await response.json()) as { message: { id: string } }).message.id,
		);
		if (sends.length === 1) await route.abort();
		else await route.fulfill({ response });
	});

	const base = localhostBase();
	await page.goto(`${base}/#/catch-up`);
	const row = page.locator('li[data-result="100"]');
	await row.getByRole("button", { name: "Review turn" }).click();
	await page.getByRole("button", { name: /checkout\.ts/ }).click();
	await expect(page.getByText(line, { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Quote lines" }).click();
	const firstLine = page.getByRole("spinbutton", { name: "First review line" });
	await firstLine.fill((await firstLine.getAttribute("max"))!);
	await page.getByRole("button", { name: "Add to handoff" }).click();

	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	await expect(draft).toHaveValue(/\+return historicalCheckoutProof;/);
	await expect(draft).toHaveValue(/Take over the work of/);
	await expect(draft).not.toHaveValue(/return old;|newer unrelated/);
	await page.getByLabel("Existing destination").selectOption(destination);
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	const retry = page.getByRole("button", { name: "Retry same send" });
	await expect(retry).toBeVisible();
	await page.reload();
	await expect(draft).toHaveValue(/\+return historicalCheckoutProof;/);
	await retry.click();
	const destLink = page.getByRole("link", {
		name: "Open destination conversation",
	});
	await expect(destLink).toBeVisible();
	expect(sends).toHaveLength(2);
	expect(sends[1]).toEqual(sends[0]);
	expect(new Set(accepted).size).toBe(1);

	await page.getByRole("button", { name: "Back to turn review" }).click();
	await page.getByRole("button", { name: "Back to Catch up" }).click();
	await expect(row).toBeInViewport();
	expect(markedRead).toBe(false);
	const idx = errors.findIndex((m) =>
		/^(?:Failed to load resource: )?(?:Load failed|net::ERR_FAILED)$/i.test(m),
	);
	if (idx !== -1) errors.splice(idx, 1);
});

test("phone can stage a handoff from the exact child transcript", async ({
	page,
	request,
}) => {
	const parent = await agentId(request, "name=apparish-auth");
	const child = `${parent}/sub:a2fix`;
	const detail = (await (
		await request.get(`/api/v1/subagents/${encodeURIComponent(child)}`, {
			headers: { "X-Pulsar": "1" },
		})
	).json()) as { name: string };
	await page.route(
		`**/api/v1/agents/${encodeURIComponent(child)}/transcript*`,
		(r) =>
			r.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						{
							id: "child-request",
							ts: 1,
							role: "user",
							kind: "text",
							text: "Inspect child.",
						},
						{
							id: "child-result",
							ts: 2,
							role: "assistant",
							kind: "text",
							text: "Only the child changed this file.",
						},
					],
				},
			}),
	);
	await page.goto(
		`${localhostBase()}/#/handoff?${new URLSearchParams({ source: child, event: "child-result" })}`,
	);
	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	await expect(draft).toHaveValue(/Take over the work of[\s\S]*inspect_agent/, {
		timeout: 15_000,
	});
	expect(await draft.inputValue()).toContain(detail.name);
	await expect(
		page.getByRole("link", { name: "Open source conversation" }),
	).toHaveAttribute(
		"href",
		`#/s/${encodeURIComponent(child)}?event=child-result`,
	);
});
