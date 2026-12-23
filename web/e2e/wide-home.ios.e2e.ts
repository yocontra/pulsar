import { expect, test } from "./fixtures.ts";
import { H } from "./helpers.ts";

test("wide Home opens a recent session beside the tree and explains empty recents", async ({
	page,
	request,
}) => {
	const response = await request.get("/api/v1/recent", { headers: H });
	expect(response.ok()).toBe(true);
	const { items } = (await response.json()) as {
		items: { id: string; name: string; machineId: string }[];
	};
	await page.route("**/api/v1/recent", (route) => route.fulfill({ response }));
	const session = items[0]!;
	await page.setViewportSize({ width: 951, height: 669 });
	await page.goto("/#/");
	const workspace = page.getByRole("complementary", { name: "Workspace" });
	await expect(workspace.getByRole("tree", { name: "Machines" })).toBeVisible();
	const recent = page.getByRole("region", { name: "Recent sessions" });
	const first = recent.locator("[data-agent]").first();
	await expect(first).toHaveAttribute("data-agent", session.id);
	// Every Home section header starts 4 px inside the edge of its rows.
	expect(
		(await recent.getByRole("heading").boundingBox())!.x -
			(await first.boundingBox())!.x,
	).toBe(4);

	await first.tap();
	await expect(page).toHaveURL(`/#/a/${encodeURIComponent(session.id)}`);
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
	await expect(search).toHaveValue("no-such-project");
	await expect(selected).toHaveCount(0);

	await page.route("**/api/v1/recent", (route) =>
		route.fulfill({ json: { items: [] } }),
	);
	await page.setViewportSize({ width: 669, height: 951 });
	await page.goto("/?empty=1#/");
	await expect(recent).toContainText("Group ·");
	await page.route("**/api/v1/rooms*", (r) =>
		r.fulfill({ json: { items: [] } }),
	);
	await page.goto("/?empty=2#/");
	await expect(recent).toHaveText(/No recent sessions/);
	await expect(
		page.getByRole("button", { name: "New agent", exact: true }),
	).toBeVisible();
	await page.setViewportSize({ width: 466, height: 678 });
	await expect(recent).toHaveCount(0);
	await expect(page.getByRole("tree", { name: "Machines" })).toBeVisible();
});
