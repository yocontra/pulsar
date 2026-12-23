import { agentId, expect, test } from "./fixtures.ts";
import { isPhone } from "./helpers.ts";

test("folder and request filters can be cleared after a miss", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	await page.goto(`/#/file/${encodeURIComponent(id)}`);
	const filter = page.getByRole("searchbox", { name: "Filter this folder" });
	await filter.fill("readMe");
	const files = page.getByLabel("Files", { exact: true }).last();
	await expect(files).toContainText("README.md");
	await expect(files).not.toContainText("package.json");
	await filter.fill("absent-name-123");
	await expect(page.getByText("No matching files")).toBeVisible();
	await filter.clear();
	await expect(files).toContainText("package.json");
	await page.goto("/#/needs");
	const requests = page.getByRole("searchbox", { name: "Filter requests" });
	await requests.fill("nonexistent-request-123");
	await expect(page.getByText("No request matches the filter.")).toBeVisible();
	await requests.clear();
	await expect(page.getByText("No request matches the filter.")).toHaveCount(0);
});

test("cold search lists recent conversations on phone", async ({ page }) => {
	test.skip(!isPhone());
	await page.goto("/#/search");
	await expect(
		page.getByText("Recent conversations", { exact: true }),
	).toBeVisible();
	await page.locator("#p-search-q").fill("auth");
	await expect(
		page.getByText("Recent conversations", { exact: true }),
	).toHaveCount(0);
});
