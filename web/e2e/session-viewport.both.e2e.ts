import { test as base, expect, scrollConversationUp } from "./fixtures.ts";
import { isPhone, mockRealtime, restoreMock } from "./helpers.ts";

const test = base.extend<{ quietAgent: string }>({
	quietAgent: async ({ request, page }, use) => {
		const { id } = await mockRealtime(request, {
			action: "add-agent",
			name: "viewport",
			harness: "omp",
		});
		try {
			await mockRealtime(request, {
				action: "transcript-missing",
				id: id!,
				missing: null,
				quiet: true,
			});
			await use(id!);
		} finally {
			try {
				if (!page.isClosed()) await page.goto("about:blank");
			} finally {
				await restoreMock(request);
			}
		}
	},
});

for (const count of [0, 40]) {
	test(`session with ${count} events fills viewport and keeps composer docked`, async ({
		page,
		quietAgent: id,
	}) => {
		const mobile = isPhone();
		const isTranscript = (u: URL) =>
			u.pathname === `/api/v1/agents/${encodeURIComponent(id)}/transcript`;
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
		const [session, dock] = [
			page.locator("section.session:visible"),
			page.locator("section.session:visible .composer"),
		];
		const scroller = session.locator(".ds-scroller > div").first();
		await expect(dock.locator("textarea")).toBeVisible();
		await expect(session.locator(".transcript-skel")).toHaveCount(0);
		if (count)
			await expect(
				session.getByText(`Viewport turn ${count - 1}`, { exact: true }),
			).toBeVisible();

		await expect
			.poll(() =>
				session.evaluate((s, mob) => {
					const shellBox = s
						.closest(mob ? ".ion-page" : ".d-app")!
						.getBoundingClientRect();
					const frame = mob
						? { bottom: innerHeight, right: innerWidth }
						: s.closest(".d-main")!.getBoundingClientRect();
					const [box, comp] = [
						s.getBoundingClientRect(),
						s.querySelector(".composer")!.getBoundingClientRect(),
					];
					return (
						Math.abs(shellBox.top) < 2 &&
						Math.abs(shellBox.bottom - innerHeight) < 2 &&
						Math.abs(box.bottom - frame.bottom) < 2 &&
						comp.bottom <= frame.bottom + 1 &&
						comp.bottom >= frame.bottom - 48
					);
				}, mobile),
			)
			.toBe(true);

		const overflow = () =>
			scroller.evaluate((el) => el.scrollHeight - el.clientHeight);
		if (count === 0) {
			await expect(scroller.locator("[data-msg-id]")).toHaveCount(0);
			await expect.poll(overflow).toBeLessThanOrEqual(1);
			return;
		}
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
		const before = await dock.boundingBox();
		if (mobile) await scrollConversationUp(scroller, "top");
		else {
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
		expect((await dock.boundingBox())!.y).toBeCloseTo(before!.y, 0);
		expect(await page.evaluate(() => window.scrollY)).toBe(0);
	});
}
