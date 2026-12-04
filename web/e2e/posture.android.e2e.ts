import { agentId, expect, test } from "./fixtures.ts";

test("folding a conversation keeps its draft and places both panes outside the hinge", async ({
	page,
	request,
}) => {
	const id = await agentId(request, "name=apparish-auth");
	const path = `/#/a/${encodeURIComponent(id)}`;
	const viewport = { width: 951, height: 669 };
	await page.setViewportSize(viewport);
	await page.goto(path);
	const field = page.getByRole("textbox", { name: "Message", exact: true });
	const draft = "Check billing before we choose an account ID.";
	await field.fill(draft);
	await field.blur();
	const cdp = await page.context().newCDPSession(page);
	const workspace = page.getByRole("complementary", { name: "Workspace" });
	const session = page.locator(".p-agent .session.mobile");
	const transcript = session.locator(".ds-scroller");
	const composer = session.locator(".m-composer");
	for (const [orientation, offset, posture] of [
		["vertical", 401, "folded"],
		["horizontal", 300, "continuous"],
		["vertical", 401, "continuous"],
	] as const) {
		const maskLength = 24;
		// Set the emulated screen bounds with the feature. Playwright's
		// Pixel screen otherwise has different dimensions from its viewport.
		await cdp.send("Emulation.setDeviceMetricsOverride", {
			...viewport,
			screenWidth: viewport.width,
			screenHeight: viewport.height,
			deviceScaleFactor: 1,
			mobile: true,
			displayFeature: { orientation, offset, maskLength },
		});
		await cdp.send("Emulation.setDevicePostureOverride", {
			posture: { type: posture },
		});
		const book = orientation === "vertical";
		const axis = book ? "horizontal" : "vertical";
		await expect
			.poll(() =>
				page.evaluate(
					(q) => matchMedia(q).matches,
					`(device-posture: ${posture}) and (${axis}-viewport-segments: 2)`,
				),
			)
			.toBe(true);
		if (book) {
			await expect(workspace).toBeVisible();
			await expect
				.poll(async () => {
					const bounds = await workspace.boundingBox();
					return bounds && Math.round(bounds.x + bounds.width);
				})
				.toBe(offset);
			await expect
				.poll(async () => Math.round((await session.boundingBox())?.x ?? -1))
				.toBe(offset + maskLength);
		} else {
			await expect(workspace).toBeHidden();
			await expect(transcript).toBeVisible();
			await expect(composer).toBeVisible();
			await expect
				.poll(async () => {
					const bounds = await transcript.boundingBox();
					return bounds ? Math.round(bounds.y + bounds.height) : Infinity;
				})
				.toBeLessThanOrEqual(offset);
			await expect
				.poll(async () => Math.round((await composer.boundingBox())?.y ?? -1))
				.toBeGreaterThanOrEqual(offset + maskLength);
		}
		await expect(field).toBeInViewport();
		await expect(field).toHaveValue(draft);
		await expect(page).toHaveURL(path);
	}
});
