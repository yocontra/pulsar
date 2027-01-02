import { expect, proveInSheet, test } from "./fixtures.ts";
import { apiGet, setupPasskey } from "./helpers.ts";

type Row = {
	id: string;
	harness: string;
	machine: string;
	cwd: string | null;
	state: string;
};

for (const full of [true, false])
	test(`a new agent ${full ? "continues the full conversation" : "gets instructions when its harness cannot continue"}`, async ({
		browser,
		screen,
		request,
		app,
	}) => {
		await setupPasskey(browser, request, app.baseUrl);
		const { items } = await apiGet<{ items: Row[] }>(
			request,
			"/api/v1/agents?limit=200",
		);
		const source = items.find(
			(a) => a.harness === "claude" && a.cwd && !a.id.includes("/sub:"),
		)!;
		await browser.evaluate((id) => {
			location.hash = `#/handoff?source=${encodeURIComponent(id)}`;
			return null;
		}, source.id);
		await screen.getByRole("button", { name: /^New agent…/ }).click();

		const draft = screen.getByTestId("launch-draft");
		const mode = draft.getByTestId("handoff-mode");
		await draft.getByTestId("launch-harness").click();
		await screen.getByRole("option", { name: /OpenCode/ }).click();
		await expect(mode).toContainText("gets instructions to read");
		if (full) {
			await draft.getByTestId("launch-harness").click();
			await screen.getByRole("option", { name: /Codex/ }).click();
			await expect(mode).toHaveText("Codex continues the full conversation.");
		} else
			await draft
				.getByRole("textbox", { name: "First message" })
				.fill("Use the test database");

		const launched = Promise.withResolvers<string>();
		await browser.route("**/api/v1/agents/launch", (route) => {
			launched.resolve(route.request.postData ?? "{}");
			return route.continue();
		});
		await draft.getByRole("button", { name: "Start agent" }).click();
		await proveInSheet(screen);
		const { params } = JSON.parse(await launched.promise);
		expect(params).toMatchObject({
			harness: full ? "codex" : "opencode",
			parentAgentId: source.id,
			lineageKind: "handoff",
		});
		expect(params.convert).toBe(full || undefined);
		if (full) expect(params.prompt).toBeUndefined();
		else
			expect(params.prompt).toMatch(
				/inspect_agent[\s\S]*Use the test database$/,
			);
	});
