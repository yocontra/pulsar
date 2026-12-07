import type { AgentRow } from "../src/api/types.ts";
import { agentId, expect, test } from "./fixtures.ts";

test("a saved conversation hands off a selected request and result without resuming it", async ({
	page,
	request,
}) => {
	const seed = await agentId(request, "name=apparish-auth");
	const source = "claude:saved-handoff";
	const id = encodeURIComponent(source);
	const response = await request.get(
		`/api/v1/agents/${encodeURIComponent(seed)}`,
		{ headers: { "X-Pulsar": "1" } },
	);
	const live = (await response.json()) as AgentRow;
	await page.route(`**/api/v1/agents/${id}`, (route) =>
		route.fulfill({
			json: {
				...live,
				id: source,
				name: "Saved billing work",
				archived: true,
				status: "gone",
				state: "offline",
				needsYou: null,
				capabilities: { ...live.capabilities, resume: true },
			},
		}),
	);
	await page.route(
		new RegExp(
			`/api/v1/agents/${id}/(?:changes|usage|subagents)(?:\\?|$)`,
			"i",
		),
		async (route) => {
			const url = route.request().url().replace(id, encodeURIComponent(seed));
			await route.fulfill({ response: await route.fetch({ url }) });
		},
	);
	await page.route(
		new RegExp(`/api/v1/agents/${id}/transcript(?:\\?|$)`, "i"),
		(route) =>
			route.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						{
							id: "request-1",
							ts: 1,
							role: "user",
							kind: "text",
							text: "Review the first billing case.",
						},
						{
							id: "result-1",
							ts: 2,
							role: "assistant",
							kind: "text",
							text: "The first billing case is ready.",
						},
						{
							id: "request-2",
							ts: 3,
							role: "user",
							kind: "text",
							text: "Review the second billing case.",
						},
						{
							id: "result-2",
							ts: 4,
							role: "assistant",
							kind: "text",
							text: "The second billing case is ready.",
						},
						{
							id: "interrupted-2",
							ts: 5,
							role: "system",
							kind: "system",
							subtype: "interrupted",
							text: "Turn interrupted",
						},
					],
				},
			}),
	);
	await page.goto(`/#/a/${id}`);
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
	await expect(
		page.getByRole("textbox", { name: "Review and edit the handoff" }),
	).toHaveValue(/Take over the work of[\s\S]*inspect_agent/);
	await page.getByRole("link", { name: "Open source conversation" }).click();
	await page
		.getByText("The first billing case is ready.", { exact: true })
		.dispatchEvent("contextmenu");
	await page.getByText("Hand off this turn", { exact: true }).click();
	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	// The text names the source; the next agent reads its turns with inspect_agent.
	await expect(draft).toHaveValue(/inspect_agent/);
	await expect(draft).not.toHaveValue(/billing case/);
	await page.getByRole("link", { name: "Open source conversation" }).click();
	await expect(page).toHaveURL(/event=result-1/);
	await expect(
		page.getByRole("button", { name: "Resume session" }),
	).toBeVisible();
});
