import type { ServerEvents } from "../src/api/types.ts";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";

test("provisional rekey preserves history and live conversation title/notices stay scoped", async ({
	page,
	request,
}) => {
	const [from, to] = await Promise.all([
		agentId(request, "name=apparish-auth"),
		agentId(request, "name=codex@apparish"),
	]);
	const go = (id: string) =>
		page.evaluate((a) => {
			location.hash = `#/a/${encodeURIComponent(a)}`;
		}, id);
	const notice = (data: ServerEvents["sessionNotice"]) =>
		mockRealtime(request, { action: "session-notice", notice: data });
	try {
		await ready(page);
		await go(from);
		await expect(
			page.getByRole("region", { name: "Session apparish-auth" }),
		).toBeVisible();
		const originalLength = await page.evaluate(() => history.length);
		for (const transition of [
			{ from: to, to: from },
			{ from, to },
		])
			await mockRealtime(request, { action: "session-rekey", ...transition });
		await expect(
			page.getByRole("region", { name: "Session codex@apparish" }),
		).toBeVisible();
		expect(await page.evaluate(() => decodeURIComponent(location.hash))).toBe(
			`#/a/${to}`,
		);
		expect(await page.evaluate(() => history.length)).toBe(originalLength);

		await go(from);
		// Realtime changes reach only open sessions: wait for this one first.
		await expect(
			page.getByRole("region", { name: "Session apparish-auth" }),
		).toBeVisible();
		const subject = page.locator(".session-conversation-title:visible");
		const toasts = page.locator('.toast[role="status"], [data-sonner-toast]');
		// The page can subscribe a moment after it shows the session.
		await expect(async () => {
			await mockRealtime(request, {
				action: "session-title",
				id: from,
				title: "Provider subject for this chat",
			});
			await expect(subject).toHaveText("Provider subject for this chat", {
				timeout: 1000,
			});
		}).toPass();
		await notice({
			agentId: to,
			title: "A different chat warning",
			severity: "warning",
		});
		await notice({
			agentId: from,
			title: "This chat warning",
			severity: "warning",
			description: "Check provider state",
		});
		await expect(
			toasts.filter({ hasText: "This chat warning · Check provider state" }),
		).toBeVisible();
		await expect(
			toasts.filter({ hasText: "A different chat warning" }),
		).toHaveCount(0);
		await go(to);
		await expect(subject).toHaveCount(0);
		await go(from);
		await mockRealtime(request, {
			action: "session-title",
			id: from,
			title: null,
		});
		await expect(subject).toHaveCount(0);
	} finally {
		await restoreMock(request);
	}
});
