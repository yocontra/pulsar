import { agentId, expect, test } from "./fixtures.ts";

test("open exact overlap evidence and compose for only its contributors", async ({
	page,
	request,
}) => {
	const ids = [
		await agentId(request, "name=apparish-auth machine=studio"),
		await agentId(request, "name=omp@apparish machine=studio"),
	];
	await page.route("**/api/v1/project-overlaps?*", (route) =>
		route.fulfill({
			json: {
				items: [],
				counterparts: [
					{
						path: "src/checkout.ts",
						machine: "studio",
						agents: ids.map((id, i) => ({
							id,
							name: `Contributor ${i + 1}`,
							event: `edit-${i}`,
						})),
					},
				],
				skipped: 1,
				linkedUnavailable: ["older peer"],
			},
		}),
	);
	await page.goto(`/#/n/${encodeURIComponent("m:studio/p:apparish")}`);
	await page.getByText("Overlapping edits", { exact: true }).click();
	await expect(page.getByText("Separate worktrees · studio")).toBeVisible();
	await expect(
		page.getByRole("link", { name: "Contributor 1" }),
	).toHaveAttribute("href", `#/a/${encodeURIComponent(ids[0]!)}?event=edit-0`);
	await expect(
		page.getByText("Linked worktree checks are unavailable on older peer."),
	).toBeVisible();
	await page.getByRole("button", { name: "Message these agents" }).click();
	expect(new URL(page.url()).hash).toBe(
		`#/ids?ids=${ids.map(encodeURIComponent).join(",")}`,
	);
	const send = page.waitForRequest(
		(entry) =>
			entry.url().endsWith("/api/v1/send") && entry.method() === "POST",
	);
	await page
		.locator(".scope .composer-input")
		.fill("Please coordinate the shared checkout changes.");
	await page.locator(".scope .send-btn").click();
	expect((await send).postDataJSON()).toMatchObject({ ids, dryRun: true });
	await expect(page.locator(".confirm-inline")).toContainText(
		"Send to 2 agents",
	);
	const confirmed = page.waitForRequest(
		(entry) =>
			entry.url().endsWith("/api/v1/send") && entry.method() === "POST",
	);
	await page.getByRole("button", { name: "Confirm send to 2" }).click();
	const body = (await confirmed).postDataJSON();
	expect(body.ids).toEqual(ids);
	expect(body.to).toBeUndefined();
});
