import { test as base, expect, scrollConversationUp } from "./fixtures.ts";

import { realtime } from "./live.shared.ts";

const test = base.extend<{ quietAgent: string }>({
	quietAgent: async ({ request, page }, use) => {
		// Pool agents can have an inline approval taller than the two test turns.
		const added = await realtime(request, {
			action: "add-agent",
			name: "viewport",
			harness: "omp",
		});
		const { id } = (await added.json()) as { id: string };
		try {
			await realtime(request, {
				action: "transcript-missing",
				id,
				missing: null,
				quiet: true,
			});
			await use(id);
		} finally {
			// Leave the chat before removing its fixture. Its live subscription
			// otherwise requests the deleted agent during cleanup.
			try {
				if (!page.isClosed()) await page.goto("about:blank");
			} finally {
				await realtime(request, { action: "restore" });
			}
		}
	},
});

export function sessionViewport(mobile: boolean) {
	for (const count of [0, 2, 40]) {
		test(`a session with ${count} events fills the viewport and keeps the composer docked`, async ({
			page,
			quietAgent: id,
		}) => {
			const isTranscript = (url: URL) =>
				url.pathname === `/api/v1/agents/${encodeURIComponent(id)}/transcript`;
			await page.route(isTranscript, (route) =>
				route.fulfill({
					json: {
						available: true,
						cursor: null,
						events: Array.from({ length: count }, (_, i) => ({
							id: `viewport-${i}`,
							ts: Date.now() + i,
							role: i % 2 === 0 ? "user" : "assistant",
							kind: "text",
							text: `Viewport turn ${i}`,
						})),
					},
				}),
			);
			const response = page.waitForResponse((r) =>
				isTranscript(new URL(r.url())),
			);
			await page.goto(`/#/a/${encodeURIComponent(id)}`);
			await response;
			const session = page.locator("section.session:visible");
			const dock = session.locator(".composer");
			const scroller = session.locator(".ds-scroller > div").first();
			await expect(dock.locator("textarea")).toBeVisible();
			await expect(session.locator(".transcript-skel")).toHaveCount(0);
			if (count)
				await expect(
					session.getByText(`Viewport turn ${count - 1}`, { exact: true }),
				).toBeVisible();
			await expect
				.poll(() =>
					session.evaluate((s, mobile) => {
						const shell = s.closest(mobile ? ".ion-page" : ".d-app")!;
						const shellBox = shell.getBoundingClientRect();
						const frameBox = mobile
							? { bottom: innerHeight, right: innerWidth }
							: s.closest(".d-main")!.getBoundingClientRect();
						const rootBox = document
							.getElementById("app")!
							.getBoundingClientRect();
						const box = s.getBoundingClientRect();
						const composer = s
							.querySelector(".composer")!
							.getBoundingClientRect();
						const fits =
							Math.abs(shellBox.top) < 2 &&
							Math.abs(shellBox.left) < 2 &&
							Math.abs(shellBox.bottom - innerHeight) < 2 &&
							Math.abs(shellBox.right - innerWidth) < 2 &&
							Math.abs(box.bottom - frameBox.bottom) < 2 &&
							Math.abs(box.right - frameBox.right) < 2 &&
							composer.bottom <= frameBox.bottom + 1 &&
							composer.bottom >= frameBox.bottom - 48;
						return {
							fits,
							rootWidth: Math.round(rootBox.width),
							rootHeight: Math.round(rootBox.height),
							width: Math.round(shellBox.width),
							height: Math.round(shellBox.height),
						};
					}, mobile),
				)
				.toEqual({
					fits: true,
					rootWidth: page.viewportSize()!.width,
					rootHeight: page.viewportSize()!.height,
					width: page.viewportSize()!.width,
					height: page.viewportSize()!.height,
				});
			const overflow = () =>
				scroller.evaluate((el) => el.scrollHeight - el.clientHeight);
			if (count < 40) {
				await expect(scroller.locator("[data-msg-id]")).toHaveCount(count);
				await expect.poll(overflow).toBeLessThanOrEqual(1);
				if (count) {
					const first = await session
						.getByText("Viewport turn 0", { exact: true })
						.boundingBox();
					const top = await scroller.boundingBox();
					expect(first!.y - top!.y).toBeLessThan(168);
				}
			} else {
				await expect.poll(overflow).toBeGreaterThan(100);
				const fromEnd = () =>
					scroller.evaluate(
						(el) => el.scrollHeight - el.clientHeight - el.scrollTop,
					);
				await expect.poll(fromEnd).toBeLessThan(2);
				const input = dock.locator("textarea");
				const initialHeight = (await dock.boundingBox())!.height;
				await input.fill("Review\nthe\nlast\nchange");
				await expect
					.poll(async () => (await dock.boundingBox())!.height)
					.toBeGreaterThan(initialHeight);
				await expect.poll(fromEnd).toBeLessThan(2);
				await input.fill("");
				await input.blur();
				const viewport = page.viewportSize()!;
				const resize = async (height: number) => {
					await page.setViewportSize({ ...viewport, height });
					// WebKit can acknowledge the resize before Ionic lays out the
					// session. Measure the dock only after its viewport has changed.
					if (mobile) {
						await expect
							.poll(() =>
								session.evaluate((el) =>
									Math.round(el.getBoundingClientRect().bottom),
								),
							)
							.toBe(height);
					} else {
						await expect
							.poll(() =>
								session.evaluate((el) =>
									Math.abs(
										Math.round(
											el.getBoundingClientRect().bottom -
												el.closest(".d-main")!.getBoundingClientRect().bottom,
										),
									),
								),
							)
							.toBeLessThanOrEqual(1);
					}
				};
				// A window resize changes the desktop scroll area. On phones the
				// multiline composer above exercises the dock and its insets.
				if (!mobile) await resize(viewport.height - 100);
				await expect.poll(fromEnd).toBeLessThan(2);
				const before = await dock.boundingBox();
				if (mobile) {
					await scrollConversationUp(scroller, "top");
				} else {
					await scroller.hover();
					await page.mouse.wheel(
						0,
						-(await scroller.evaluate((el) => el.scrollHeight)),
					);
				}
				await expect(
					session.getByRole("button", { name: "Jump to latest" }),
				).toBeVisible();
				await expect
					.poll(() => scroller.evaluate((el) => el.scrollTop))
					.toBeLessThan(2);
				const after = await dock.boundingBox();
				expect(after!.y).toBeCloseTo(before!.y, 0);
				expect(await page.evaluate(() => window.scrollY)).toBe(0);
				if (mobile) {
					await input.fill("Review\nthe\nlast\nchange");
					await expect
						.poll(async () => (await dock.boundingBox())!.height)
						.toBeGreaterThan(initialHeight);
				} else {
					await resize(viewport.height);
				}
				await expect(
					session.getByRole("button", { name: "Jump to latest" }),
				).toBeVisible();
				expect(await scroller.evaluate((el) => el.scrollTop)).toBeLessThan(2);
			}
		});
	}
}
