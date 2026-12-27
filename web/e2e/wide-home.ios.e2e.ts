import { expect, test } from "./fixtures.ts";
import { H } from "./helpers.ts";

test("wide Home shows the agent wall beside the tree and explains empty state", async ({
	page,
	request,
}) => {
	const response = await request.get(
		"/api/v1/agents?selector=*&sort=attention&limit=100",
		{ headers: H },
	);
	expect(response.ok()).toBe(true);
	const { items } = (await response.json()) as {
		items: { id: string; name: string; machineId: string }[];
	};
	await page.setViewportSize({ width: 951, height: 669 });
	await page.goto("/#/");
	const workspace = page.getByRole("complementary", { name: "Workspace" });
	await expect(workspace.getByRole("tree", { name: "Machines" })).toBeVisible();
	const wall = page.getByTestId("agent-wall");
	const first = wall.getByTestId("wall-tile").first();
	await expect(first).toBeVisible();
	const tileId = await first.getAttribute("data-agent");
	const agent = items.find((a) => a.id === tileId);
	expect(agent).toBeTruthy();

	await first.tap();
	await expect(page).toHaveURL(`/#/a/${encodeURIComponent(agent!.id)}`);
	const selected = workspace
		.locator('[aria-current="page"] [data-agent]')
		.filter({ hasText: agent!.name });
	await expect(selected).toBeInViewport();
	const machine = workspace.locator(
		`[data-node="m:${encodeURIComponent(agent!.machineId)}"]`,
	);
	await machine.tap();
	await expect(machine).toHaveAttribute("aria-expanded", "false");
	await expect(selected).toHaveCount(0);

	await page.goBack();
	const search = workspace.getByLabel("Search agents and messages");
	await search.fill("no-such-project");
	await expect(
		workspace.getByText(/No machines, projects or agents match/),
	).toBeVisible();
	await expect(wall.getByText(/No agents match/)).toBeVisible();
	await expect(search).toHaveValue("no-such-project");

	await page.route(/\/api\/v1\/bootstrap(\?|$)/, async (route) => {
		const res = await route.fetch();
		const json = (await res.json()) as Record<string, unknown>;
		await route.fulfill({
			response: res,
			json: {
				...json,
				tree: { items: [], total: 0, nextCursor: null },
				attention: { items: [], total: 0 },
				recent: { items: [] },
			},
		});
	});
	await page.route(/\/api\/v1\/agents(\/|\?|$)/, (route) =>
		route.fulfill({ json: { items: [], total: 0 } }),
	);
	await page.route(/\/api\/v1\/recent(\/|\?|$)/, (route) =>
		route.fulfill({ json: { items: [] } }),
	);
	await page.route(/\/api\/v1\/tree(\/|\?|$)/, (route) =>
		route.fulfill({ json: { items: [], total: 0 } }),
	);
	await page.route(/\/api\/v1\/attention(\/|\?|$)/, (route) =>
		route.fulfill({ json: { items: [], total: 0 } }),
	);
	await page.route(/\/api\/v1\/events(\?|$)/, (route) =>
		route.fulfill({ contentType: "text/event-stream", body: ": ok\n\n" }),
	);
	// The stubbed stream ends at once, so the app would show its saved agents.
	// The page saves them again when it closes: clear them in the next load.
	await page.addInitScript(() => localStorage.clear());
	await page.setViewportSize({ width: 669, height: 951 });
	await page.goto("/?empty=1#/");
	await expect(wall).toContainText("No agents connected yet.");
	await expect(
		page.getByRole("button", { name: "New agent", exact: true }),
	).toBeVisible();
	await page.setViewportSize({ width: 466, height: 678 });
	await expect(workspace).toBeHidden();
	await expect(wall).toBeVisible();
});
