import { expect, test } from "./fixtures.ts";
import { isPhone, openAgent } from "./helpers.ts";

test("a turn's changed files and their diffs", async ({ page, request }) => {
	await openAgent(page, request, "fixture=blocks");
	const codex = page
		.locator('[data-turn-changes="3"]')
		.filter({ hasText: "+2" });
	await expect(codex).toHaveCount(1);
	await expect(codex).toHaveAttribute("data-turn-changes", "3");
	const head = codex.locator(".ds-turnchg-head");
	await head.scrollIntoViewIfNeeded();
	await expect(head).toContainText("+2");
	await expect(head).toContainText("−1");
	await expect(head).toHaveAttribute("aria-expanded", "false");
	await head.click();
	await expect(head).toHaveAttribute("aria-expanded", "true");

	const files = codex.locator(".ds-turnchg-item");
	await expect(files).toHaveCount(3);
	await expect(files.nth(0)).toHaveAttribute("data-path", "src/net/retry.ts");
	await expect(files.nth(1)).toContainText("index.ts");
	await expect(files.nth(2)).toContainText("Deleted");

	const retry = files.nth(0);
	await retry.locator(".ds-turnchg-file").click();
	const diff = retry.locator(".ds-turnchg-diff");
	await expect(diff).toBeVisible();
	await expect(diff).toHaveClass(isPhone() ? /unified/ : /split/);
	await expect(diff).toContainText("tries = 3");
	await expect(codex.locator(".ds-turnchg-diff")).toHaveCount(1);

	const all = codex.locator(".ds-turnchg-all");
	await expect(all).toHaveText("Show all diffs");
	await all.click();
	await expect(all).toHaveText("Hide all diffs");
	await expect(codex.locator(".ds-turnchg-diff")).toHaveCount(2);
	await expect(files.nth(2)).toContainText("The file was deleted.");
	await all.click();
	await expect(codex.locator(".ds-turnchg-diff")).toHaveCount(0);

	await head.click();
	await expect(files).toHaveCount(0);
});
