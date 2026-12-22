import { agentId, expect, ready, test } from "./fixtures.ts";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

test("an image that this page already loaded does not download again", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "status=idle machine=edge-19");
	const other = await agentId(request, "name=apparish-auth machine=studio");
	const base = `/api/v1/agents/${encodeURIComponent(id)}/transcript`;
	let downloads = 0;
	await page.route(
		(url) => url.pathname === base,
		(route) =>
			route.fulfill({
				json: {
					events: [
						{
							id: "shot",
							ts: Date.now() - 60_000,
							role: "user",
							kind: "text",
							text: "A screenshot",
							images: [
								{
									id: "shot#1",
									mediaType: "image/png",
									url: `${base}/images/shot1`,
								},
							],
						},
					],
					cursor: null,
					available: true,
				},
			}),
	);
	await page.route(
		(url) => url.pathname === `${base}/images/shot1`,
		(route) => {
			downloads++;
			return route.fulfill({ contentType: "image/png", body: PNG });
		},
	);
	// The mock gives every session images of its own.
	await page.route(
		(url) =>
			url.pathname === `/api/v1/agents/${encodeURIComponent(other)}/transcript`,
		(route) =>
			route.fulfill({
				json: {
					events: [
						{
							id: "plain",
							ts: Date.now() - 60_000,
							role: "user",
							kind: "text",
							text: "No image here",
						},
					],
					cursor: null,
					available: true,
				},
			}),
	);
	const open = (agent: string) =>
		page.evaluate(
			(h) => {
				location.hash = h;
			},
			`#/a/${encodeURIComponent(agent)}`,
		);
	const image = page.locator(".transcript img.transcript-image");
	const shown = () =>
		expect
			.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
			.toBe(1);

	await ready(page);
	await open(id);
	await shown();
	expect(downloads).toBe(1);
	await open(other);
	await expect(page.locator(".transcript")).toContainText("No image here");
	await expect(image).toHaveCount(0);
	await open(id);
	await shown();
	await page.waitForTimeout(300);
	expect(downloads).toBe(1);
});
