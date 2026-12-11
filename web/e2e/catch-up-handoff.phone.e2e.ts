import type { TranscriptEvent } from "../src/api/types.ts";
import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import { apiGet } from "./helpers.ts";

test("phone quotes historical turn diff into handoff and stages child handoff", async ({
	page,
	request,
}) => {
	await page.setViewportSize({ width: 320, height: 680 });
	const [source, destination] = [
		await agentId(request, "name=apparish-auth"),
		await agentId(request, "name=codex@apparish"),
	];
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
	await page.goto(
		`${localhostBase()}/#/catch-up/${encodeURIComponent(source)}?at=100`,
	);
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
	await expect(draft).not.toHaveValue(/return old;|newer unrelated/);
	await page.getByLabel("Existing destination").selectOption(destination);
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	await expect(
		page.getByRole("link", { name: "Open destination conversation" }),
	).toBeVisible();

	const child = `${source}/sub:a2fix`;
	const detail = await apiGet<{ name: string }>(
		request,
		`/api/v1/subagents/${encodeURIComponent(child)}`,
	);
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
