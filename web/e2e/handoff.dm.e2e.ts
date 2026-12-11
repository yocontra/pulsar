import type { AgentRow } from "../src/api/types.ts";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	test,
	withPasskey,
} from "./fixtures.ts";
import { apiGet, isPhone, mockPost, openAgent } from "./helpers.ts";

test("review a handoff, send to existing session, and recover after reload", async ({
	page,
	request,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	const source = await openAgent(page, request, "name=apparish-auth", {
		localhost: true,
	});
	const target = await agentId(request, "name=codex@apparish");
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	await expect(draft).toHaveValue(/Take over the work of apparish-auth/);
	await expect(draft).not.toHaveValue(/https?:/);
	await draft.fill(`${await draft.inputValue()}\n\nContinue billing recovery.`);
	await page.getByLabel("Existing destination").selectOption(target);
	const sends: Array<{ clientId: string; body: string }> = [];
	await page.route("**/api/v1/send", async (route) => {
		sends.push(route.request().postDataJSON());
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		if (sends.length === 1) await route.abort();
		else await route.fulfill({ response });
	});
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	await expect(
		page.getByRole("button", { name: "Retry same send" }),
	).toBeVisible();
	await page.reload();
	await page.getByRole("button", { name: "Retry same send" }).click();
	expect(sends).toHaveLength(2);
	expect(sends[1]).toEqual(sends[0]);
	await page
		.getByRole("link", { name: "Open destination conversation" })
		.click();
	await expect(page).toHaveURL(
		new RegExp(`#/a/${encodeURIComponent(target)}$`),
	);
	await page.getByRole("link", { name: "Open handoff source" }).click();
	await expect(page).toHaveURL(
		new RegExp(`#/a/${encodeURIComponent(source)}$`),
	);
	await expect(
		page.getByRole("link", { name: "Open handoff destination" }),
	).toBeVisible();
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("start a reviewed handoff in a new harness and recover lost launch receipt", async ({
	page,
	request,
	context,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	const source = await openAgent(page, request, "name=apparish-auth", {
		localhost: true,
	});
	await withPasskey(page, request, context);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(source)}`);
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
	await page.getByRole("button", { name: "Choose a new agent" }).click();
	const draft = page.getByTestId("launch-draft");
	const prompt = draft.getByRole("textbox", { name: "First message" });
	const edited = "Use only the test database for the billing investigation.";
	await prompt.fill(edited);
	await draft.getByTestId("launch-project").click();
	await page.getByRole("button", { name: "Add path…" }).click();
	await page
		.getByRole("searchbox", { name: "Search projects..." })
		.fill("~/Projects/trust-me");
	await page.getByRole("button", { name: "Use ~/Projects/trust-me" }).click();
	await page.getByTestId("launch-harness").click();
	await page.getByRole("option", { name: /^Codex/ }).click();
	let nonce = "";
	await page.route("**/api/v1/agents/launch", async (route) => {
		nonce = route.request().postDataJSON().params.nonce;
		expect((await route.fetch()).ok()).toBe(true);
		await route.abort();
	});
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(
		page.getByRole("button", { name: "Check launch status" }),
	).toBeVisible();
	const receipt = page.waitForRequest((entry) =>
		entry.url().includes("/api/v1/launches/receipt?"),
	);
	await page.reload();
	expect(new URL((await receipt).url()).searchParams.get("nonce")).toBe(nonce);
	await mockPost(request, "launch/answer");
	await expect(page).toHaveURL(/#\/a\/codex%3A/);
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("saved conversation hands off selected request/result without resuming", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "mobile only");
	const seed = await agentId(request, "name=apparish-auth");
	const source = "claude:saved-handoff";
	const id = encodeURIComponent(source);
	const live = await apiGet<AgentRow>(
		request,
		`/api/v1/agents/${encodeURIComponent(seed)}`,
	);
	await page.route(`**/api/v1/agents/${id}`, (r) =>
		r.fulfill({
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
		async (r) =>
			r.fulfill({
				response: await r.fetch({
					url: r.request().url().replace(id, encodeURIComponent(seed)),
				}),
			}),
	);
	await page.route(
		new RegExp(`/api/v1/agents/${id}/transcript(?:\\?|$)`, "i"),
		(r) =>
			r.fulfill({
				json: {
					available: true,
					cursor: null,
					events: [
						{
							id: "request-1",
							ts: 1,
							role: "user",
							kind: "text",
							text: "Review first billing case.",
						},
						{
							id: "result-1",
							ts: 2,
							role: "assistant",
							kind: "text",
							text: "The first billing case is ready.",
						},
					],
				},
			}),
	);
	await page.goto(`/#/a/${id}`);
	await page
		.getByText("The first billing case is ready.", { exact: true })
		.dispatchEvent("contextmenu");
	await page.getByText("Hand off this turn", { exact: true }).click();
	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	await expect(draft).toHaveValue(/inspect_agent/);
	await page.getByRole("link", { name: "Open source conversation" }).click();
	await expect(page).toHaveURL(/event=result-1/);
	await expect(
		page.getByRole("button", { name: "Resume session" }),
	).toBeVisible();
});
