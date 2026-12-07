import type { TranscriptEvent } from "../src/api/types.ts";
import { agentId, expect, localhostBase, test } from "./fixtures.ts";

test("phone reviews a historical diff, recovers a lost handoff response, and returns to Catch up", async ({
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
			text: "Review the historical checkout change.",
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
	await page.route("**/api/v1/catch-up/read", (route) => {
		const changed = route.request().postDataJSON();
		markedRead ||= changed.id === item.id && changed.at === item.at;
		return route.fulfill({ json: { ok: true } });
	});
	await page.route("**/api/v1/catch-up", (route) =>
		route.fulfill({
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
	await page.route("**/api/v1/catch-up/turn?*", (route) => {
		const q = new URL(route.request().url()).searchParams;
		expect([q.get("id"), q.get("at")]).toEqual([source, String(item.at)]);
		return route.fulfill({ json: { item, events } });
	});
	await page.route(
		`**/api/v1/agents/${encodeURIComponent(source)}/transcript*`,
		(route) =>
			route.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						...events,
						{
							id: "newer-prompt",
							ts: 5,
							role: "user",
							kind: "text",
							text: "A newer unrelated request.",
						},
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
		const data = (await response.json()) as { message: { id: string } };
		accepted.push(data.message.id);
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
	const last = await firstLine.getAttribute("max");
	if (!last) throw new Error("Expected a bounded diff excerpt");
	await firstLine.fill(last);
	await page.getByRole("button", { name: "Add to handoff" }).click();

	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	await expect(draft).toHaveValue(
		/Selected historical diff quote:[\s\S]*\+return historicalCheckoutProof;/,
	);
	await expect(draft).toHaveValue(/Take over the work of/);
	await expect(draft).not.toHaveValue(/return old;|newer unrelated/);
	expect(sends).toHaveLength(0);
	expect(new URL(page.url()).hash).not.toContain("historicalCheckoutProof");
	expect(
		await page
			.locator(".handoff")
			.evaluate((el) => el.scrollWidth <= el.clientWidth),
	).toBe(true);
	await page.getByLabel("Existing destination").selectOption(destination);
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	const retry = page.getByRole("button", { name: "Retry same send" });
	await expect(retry).toBeVisible();
	await page.reload();
	await expect(draft).toHaveValue(/\+return historicalCheckoutProof;/);
	await retry.click();
	const destinationLink = page.getByRole("link", {
		name: "Open destination conversation",
	});
	await expect(destinationLink).toBeVisible();
	const href = await destinationLink.getAttribute("href");
	if (!href) throw new Error("Expected a destination link");
	expect(sends).toHaveLength(2);
	expect(sends[1]).toEqual(sends[0]);
	expect(sends[0]?.ids).toEqual([destination]);
	expect(sends[0]?.clientId).toBeTruthy();
	expect(new Set(accepted).size).toBe(1);

	const destinationAddress = encodeURIComponent(destination);
	await expect
		.poll(async () => {
			const result = await request.get(
				`${base}/api/v1/agents/${destinationAddress}/transcript`,
				{
					headers: { "X-Pulsar": "1" },
				},
			);
			expect(result.ok()).toBe(true);
			const { events: delivered } = (await result.json()) as {
				events: TranscriptEvent[];
			};
			return delivered.filter((event) => event.text.includes(line)).length;
		})
		.toBe(1);

	const freshTab = await page.context().newPage();
	try {
		await freshTab.goto(new URL(href, base).href);
		const sourceLink = freshTab.getByRole("link", {
			name: "Open handoff source",
		});
		await expect(sourceLink).toHaveAttribute("href", /event=pinned-result/);
		const reply =
			"I checked the historical patch and verified the checkout result.";
		const arrived = await request.post(`${base}/api/v1/__mock/realtime`, {
			headers: { "X-Pulsar": "1" },
			data: {
				action: "transcript",
				id: destination,
				role: "assistant",
				text: reply,
			},
		});
		expect(arrived.ok()).toBe(true);
		await expect(freshTab.getByText(reply, { exact: true })).toBeVisible({
			timeout: 15_000,
		});
	} finally {
		await freshTab.close();
	}
	await page.getByRole("button", { name: "Back to turn review" }).click();
	await page.getByRole("button", { name: "Back to Catch up" }).click();
	await expect(row).toBeInViewport();
	await expect(row).toHaveAttribute("data-conversation", source);
	await expect(row).toContainText(item.text);
	expect(markedRead).toBe(false);
	const expectedAbort = errors.findIndex((message) =>
		/^(?:Failed to load resource: )?(?:Load failed|net::ERR_FAILED)$/i.test(
			message,
		),
	);
	if (expectedAbort !== -1) errors.splice(expectedAbort, 1);
});

test("phone can stage a handoff from the exact child transcript", async ({
	page,
	request,
}) => {
	const parent = await agentId(request, "name=apparish-auth");
	const child = `${parent}/sub:a2fix`;
	const response = await request.get(
		`/api/v1/subagents/${encodeURIComponent(child)}`,
		{
			headers: { "X-Pulsar": "1" },
		},
	);
	expect(response.ok()).toBe(true);
	const detail = (await response.json()) as { name: string };
	await page.route(
		`**/api/v1/agents/${encodeURIComponent(child)}/transcript*`,
		(route) =>
			route.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						{
							id: "child-request",
							ts: 1,
							role: "user",
							kind: "text",
							text: "Inspect the child workspace.",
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
