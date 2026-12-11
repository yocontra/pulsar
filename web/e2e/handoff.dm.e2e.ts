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

test("review a handoff, send it to an existing session, and follow both links", async ({
	page,
	request,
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
	await expect(draft).toHaveValue(/inspect_agent with target/);
	await expect(draft).not.toHaveValue(/https?:/);
	await expect(
		page.getByRole("button", { name: "Send reviewed handoff" }),
	).toBeDisabled();
	await draft.fill(
		`${await draft.inputValue()}\n\nContinue with the billing recovery test.`,
	);
	await page.getByLabel("Existing destination").selectOption(target);
	await expect(page.getByText(/Destination workspace:/)).toBeVisible();
	const sent = page.waitForRequest(
		(entry) =>
			entry.url().endsWith("/api/v1/send") && entry.method() === "POST",
	);
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	expect((await sent).postDataJSON()).toMatchObject({
		ids: [target],
		body: expect.stringContaining("Continue with the billing recovery test."),
	});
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
});

test("start a reviewed handoff in a new harness and recover a lost launch receipt", async ({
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
	const handoff = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	await expect(handoff).toHaveValue(/Take over the work of apparish-auth/);
	await page.getByRole("button", { name: "Choose a new agent" }).click();
	const draft = page.getByTestId("launch-draft");
	const prompt = draft.getByRole("textbox", { name: "First message" });
	await expect(prompt).toHaveValue(/Take over the work of apparish-auth/);
	const edited = "Use only the test database for the billing investigation.";
	await prompt.fill(edited);
	await page.getByRole("button", { name: "Start agent" }).click();
	await page
		.getByRole("dialog", { name: "Prove Human" })
		.getByRole("button", { name: "Close", exact: true })
		.click();
	await expect(prompt).toHaveValue(edited);
	await draft.getByTestId("launch-project").click();
	await page.getByRole("button", { name: "Add path…" }).click();
	await page
		.getByRole("searchbox", { name: "Search projects..." })
		.fill("~/Projects/trust-me");
	await page.getByRole("button", { name: "Use ~/Projects/trust-me" }).click();
	await page.getByTestId("launch-harness").click();
	await page.getByRole("option", { name: /^Codex/ }).click();
	await expect(
		draft.getByText(/changes as a patch from inspect_agent/),
	).toBeVisible();
	let posts = 0;
	let nonce = "";
	await page.route("**/api/v1/agents/launch", async (route) => {
		posts++;
		const { params } = route.request().postDataJSON();
		expect(params.prompt).toBe(edited);
		nonce = params.nonce;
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
	await expect(draft.getByText(/tmux attach -t pulsar-/)).toBeVisible();
	expect(posts).toBe(1);
	await mockPost(request, "launch/answer");
	await expect(page).toHaveURL(/#\/a\/codex%3A/);
	await expect(
		page.getByRole("link", { name: "Open handoff source" }),
	).toBeVisible();
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("recover an existing-session send with the same message identifier after reload", async ({
	page,
	request,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	await openAgent(page, request, "name=apparish-auth", { localhost: true });
	const target = await agentId(request, "name=codex@apparish");
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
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
	await expect(
		page.getByRole("link", { name: "Open destination conversation" }),
	).toBeVisible();
	expect(sends).toHaveLength(2);
	expect(sends[1]).toEqual(sends[0]);
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("an expired handoff stays locked until the operator checks the destination", async ({
	page,
	request,
	errors,
}) => {
	test.skip(isPhone(), "desktop only");
	await openAgent(page, request, "name=apparish-auth", { localhost: true });
	const target = await agentId(request, "name=codex@apparish");
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
	const draft = page.getByLabel("Review and edit the handoff");
	await draft.fill("Check the billing retry before release.");
	await page.getByLabel("Existing destination").selectOption(target);
	const sends: string[] = [];
	await page.route("**/api/v1/send", async (route) => {
		sends.push(route.request().postDataJSON().clientId);
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		if (sends.length === 1) await route.abort();
		else await route.fulfill({ response });
	});
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	await expect(
		page.getByRole("button", { name: "Retry same send" }),
	).toBeVisible();
	await page.clock.setFixedTime(new Date(Date.now() + 10 * 60_000));
	await page.reload();
	await expect(draft).toBeDisabled();
	const destination = page.getByRole("link", {
		name: "Check destination conversation",
	});
	await expect(destination).toHaveAttribute(
		"href",
		`#/a/${encodeURIComponent(target)}`,
	);
	await expect(
		page.getByRole("button", { name: "Retry same send" }),
	).toHaveCount(0);
	await destination.click();
	await expect(page).toHaveURL(
		new RegExp(`#/a/${encodeURIComponent(target)}$`),
	);
	await page.goBack();
	await expect(draft).toBeDisabled();
	await page
		.getByRole("button", { name: "I checked the destination. Unlock draft" })
		.click();
	await expect(draft).toBeEditable();
	await expect(draft).toHaveValue("Check the billing retry before release.");
	expect(sends).toHaveLength(1);
	await draft.fill("I checked. Please continue with the invoice test.");
	await page.getByRole("button", { name: "Send reviewed handoff" }).click();
	await expect(
		page.getByRole("link", { name: "Open destination conversation" }),
	).toBeVisible();
	expect(sends).toHaveLength(2);
	expect(sends[1]).not.toBe(sends[0]);
	const aborted = errors.indexOf("Failed to load resource: net::ERR_FAILED");
	if (aborted >= 0) errors.splice(aborted, 1);
});

test("a saved conversation hands off a selected request and result without resuming it", async ({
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
	await expect(draft).toHaveValue(/inspect_agent/);
	await expect(draft).not.toHaveValue(/billing case/);
	await page.getByRole("link", { name: "Open source conversation" }).click();
	await expect(page).toHaveURL(/event=result-1/);
	await expect(
		page.getByRole("button", { name: "Resume session" }),
	).toBeVisible();
});
