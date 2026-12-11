import { expect, test } from "./fixtures.ts";
import { H } from "./helpers.ts";

test("wide Home opens a recent session beside the agent tree", async ({
	page,
	request,
}) => {
	const response = await request.get("/api/v1/recent", {
		headers: H,
	});
	expect(response.ok()).toBe(true);
	const { items } = (await response.json()) as {
		items: { id: string; name: string; machineId: string }[];
	};
	// Hold the initial ordering while the mock emits activity updates.
	await page.route("**/api/v1/recent", (route) => route.fulfill({ response }));
	const session = items[0]!;
	await page.setViewportSize({ width: 951, height: 669 });
	await page.goto("/#/");
	const workspace = page.getByRole("complementary", { name: "Workspace" });
	const machines = page.getByRole("tree", { name: "Machines" });
	await expect(machines).toHaveCount(1);
	await expect(workspace.getByRole("tree", { name: "Machines" })).toBeVisible();
	const recent = page.getByRole("region", { name: "Recent sessions" });
	const first = recent.locator("[data-agent]").first();
	await expect(first).toHaveAttribute("data-agent", session.id);
	await expect(first).toContainText(session.name);
	const heading = await recent.getByRole("heading").boundingBox();
	const row = await first.boundingBox();
	expect(heading?.x).toBe(row?.x);
	await first.tap();
	await expect(page).toHaveURL(`/#/a/${encodeURIComponent(session.id)}`);
	await expect(
		page.getByRole("textbox", { name: "Message", exact: true }),
	).toBeVisible();
	await expect(workspace.getByRole("tree", { name: "Machines" })).toBeVisible();
	const selected = workspace
		.locator('[aria-current="page"] [data-agent]')
		.filter({ hasText: session.name });
	await expect(selected).toBeInViewport();
	const machine = workspace.locator(
		`[data-node="m:${encodeURIComponent(session.machineId)}"]`,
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
	await first.tap();
	await expect(page).toHaveURL(`/#/a/${encodeURIComponent(session.id)}`);
	await expect(search).toHaveValue("no-such-project");
	await expect(selected).toHaveCount(0);
});

test("wide Home explains an empty recent list and keeps New agent available", async ({
	page,
}) => {
	await page.route("**/api/v1/recent", (route) =>
		route.fulfill({ json: { items: [] } }),
	);
	await page.setViewportSize({ width: 669, height: 951 });
	await page.goto("/#/");
	const recent = page.getByRole("region", { name: "Recent sessions" });
	await expect(recent).toHaveText(/No recent sessions/);
	await expect(
		page.getByRole("button", { name: "New agent", exact: true }),
	).toBeVisible();
	await page.setViewportSize({ width: 466, height: 678 });
	await expect(recent).toHaveCount(0);
	await expect(page.getByRole("tree", { name: "Machines" })).toBeVisible();
	await expect(page.getByRole("search")).toHaveCount(1);
});
