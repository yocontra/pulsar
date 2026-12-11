import { agentId, expect, test } from "./fixtures.ts";

test("scrolling the gallery to its last reply logs no error", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "fixture=blocks");
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	const conv = page.locator(".ds-conv").first();
	const last = conv.getByText("2 refreshes", { exact: true }).last();
	await expect(last).toBeVisible({ timeout: 15_000 });
	await expect(conv.locator("img.transcript-image").first()).toBeAttached();
	await last.scrollIntoViewIfNeeded();
	await expect(last).toBeInViewport();
	await expect
		.poll(() =>
			conv
				.locator("img")
				.evaluateAll((imgs) =>
					imgs.every((i) => (i as HTMLImageElement).complete),
				),
		)
		.toBe(true);
	await page.evaluate(
		() =>
			new Promise((r) =>
				requestAnimationFrame(() => requestAnimationFrame(() => r(null))),
			),
	);
});
