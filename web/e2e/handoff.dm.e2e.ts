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

test("review handoff, recover lost send/launch receipt, and stage child/saved handoff", async ({
	page,
	request,
	context,
	errors,
}) => {
	if (isPhone()) {
		const [seed, source] = [
			await agentId(request, "name=apparish-auth"),
			"claude:saved-handoff",
		];
		const id = encodeURIComponent(source);
		const live = await apiGet<AgentRow>(
			request,
			`/api/v1/agents/${encodeURIComponent(seed)}`,
		);
		await page.route(
			new RegExp(`/api/v1/agents/${id}(?:/|$)`, "i"),
			async (r) => {
				const tail = new URL(r.request().url()).pathname.slice(
					`/api/v1/agents/${id}`.length,
				);
				if (!tail)
					return r.fulfill({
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
					});
				if (tail === "/transcript")
					return r.fulfill({
						json: {
							available: true,
							cursor: null,
							events: [
								{
									id: "result-1",
									ts: 2,
									role: "assistant",
									kind: "text",
									text: "The first billing case is ready.",
								},
							],
						},
					});
				return r.fulfill({
					response: await r.fetch({
						url: r.request().url().replace(id, encodeURIComponent(seed)),
					}),
				});
			},
		);
		await page.goto(`/#/a/${id}`);
		await page
			.getByText("The first billing case is ready.", { exact: true })
			.dispatchEvent("contextmenu");
		await page.getByText("Hand off this turn", { exact: true }).click();
		await expect(
			page.getByRole("textbox", { name: "Review and edit the handoff" }),
		).not.toHaveValue(/inspect_agent/);
		await page.getByRole("button", { name: "Technical instructions" }).click();
		await expect(page.locator(".handoff-technical-text")).toContainText(
			"inspect_agent",
		);
		await page.getByRole("link", { name: "Open source conversation" }).click();
		await expect(page).toHaveURL(/event=result-1/);
		await expect(
			page.getByRole("button", { name: "Resume session" }),
		).toBeVisible();

		const child = `${seed}/sub:a2fix`;
		await page.goto(`/#/handoff?${new URLSearchParams({ source: child })}`);
		await expect(
			page.getByRole("link", { name: "Open source conversation" }),
		).toHaveAttribute("href", `#/s/${encodeURIComponent(child)}`);
		return;
	}

	const [source, target] = [
		await openAgent(page, request, "name=apparish-auth", { localhost: true }),
		await agentId(request, "name=codex@apparish"),
	];
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
	const draft = page.getByRole("textbox", {
		name: "Review and edit the handoff",
	});
	// The note is the user's; the tool instructions are in a collapsed part.
	await expect(draft).not.toHaveValue(/Take over the work|inspect_agent/);
	const technical = page.getByRole("button", {
		name: "Technical instructions",
	});
	await expect(technical).toHaveAttribute("aria-expanded", "false");
	await expect(page.locator(".handoff")).not.toContainText("inspect_agent");
	await technical.click();
	await expect(page.locator(".handoff-technical-text")).toContainText(
		"Take over the work of apparish-auth",
	);
	await expect(page.locator(".handoff-technical-text")).not.toContainText(
		/https?:/,
	);
	await page
		.getByRole("radiogroup", { name: "Destination" })
		.locator(`[data-id="${target}"]`)
		.click();
	const sends: Array<{ clientId: string; body: string }> = [];
	await page.route("**/api/v1/send", async (route) => {
		sends.push(route.request().postDataJSON());
		const response = await route.fetch();
		if (sends.length === 1) await route.abort();
		else await route.fulfill({ response });
	});
	await page.getByRole("button", { name: "Send handoff" }).click();
	await expect.poll(() => sends.length).toBe(1);
	await page.reload();
	await page.getByRole("button", { name: "Send again" }).click();
	await expect.poll(() => sends).toHaveLength(2);
	expect(sends[1]).toEqual(sends[0]);
	expect(sends[0]?.body).toMatch(/^Take over the work of apparish-auth/);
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

	await withPasskey(page, request, context);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(source)}`);
	await page.getByRole("button", { name: "Hand off", exact: true }).click();
	await page.getByRole("button", { name: /^New agent…/ }).click();
	const ld = page.getByTestId("launch-draft");
	await ld
		.getByRole("textbox", { name: "First message" })
		.fill("Use only test db.");
	await ld.getByTestId("launch-project").click();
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
		await route.fetch();
		await route.abort();
	});
	await page.getByRole("button", { name: "Start agent" }).click();
	await proveInSheet(page);
	await expect(
		page.getByRole("button", { name: "Check if it started" }),
	).toBeVisible();
	const receipt = page.waitForRequest((e) =>
		e.url().includes("/api/v1/launches/receipt?"),
	);
	await page.reload();
	expect(new URL((await receipt).url()).searchParams.get("nonce")).toBe(nonce);
	await expect(ld.getByText(/tmux attach -t pulsar-/)).toBeVisible();
	await mockPost(request, "launch/answer");
	await expect(page).toHaveURL(/#\/a\/codex%3A/);
	for (let i = errors.length - 1; i >= 0; i--) {
		if (errors[i] === "Failed to load resource: net::ERR_FAILED")
			errors.splice(i, 1);
	}
});
