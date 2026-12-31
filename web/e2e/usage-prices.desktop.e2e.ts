import type { UsageReport } from "../src/api/types.ts";
import { expect, ready, test } from "./fixtures.ts";
import { mockPost } from "./helpers.ts";

test.afterEach(({ request }) => mockPost(request, "usage", { reset: true }));

test("a price form starts empty for each model, and keeps focus when usage updates", async ({
	page,
}) => {
	let reads = 0;
	await page.route("**/api/v1/usage?*", async (r) => {
		const res = await r.fetch();
		const report: UsageReport = await res.json();
		reads++;
		// A report that is still scanning is read again every 3 s.
		report.scanning = true;
		report.scannedAt = Date.now();
		const row = report.rows.find((x) => x.cost === null)!;
		report.rows.push({ ...row, model: "acme-writer-2" });
		await r.fulfill({ response: res, json: report });
	});
	await ready(page);
	await page.evaluate(() => {
		location.hash = "#/usage";
	});
	await page.getByRole("button", { name: "Model prices", exact: true }).click();
	const sheet = page.getByRole("dialog", { name: "Model prices" });
	const input = sheet.getByLabel("Input", { exact: true });
	await sheet.getByRole("button", { name: "acme-coder-9" }).click();
	await input.fill("7");
	const before = reads;
	await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(before);
	await page.waitForTimeout(300);
	await expect(input).toBeFocused();

	await sheet.getByRole("button", { name: "acme-writer-2" }).click();
	await expect(input).toHaveValue("");
	await expect(sheet.getByRole("form")).toContainText("acme-writer-2");
});
