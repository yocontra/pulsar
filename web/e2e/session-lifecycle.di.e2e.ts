import type { ServerEvents } from "../src/api/types.ts";
import { agentId, expect, ready, test } from "./fixtures.ts";
import { mockRealtime, restoreMock } from "./helpers.ts";

test("provisional identity rekeys URL without adding history", async ({
	page,
	request,
}) => {
	const [from, to] = await Promise.all([
		agentId(request, "name=apparish-auth"),
		agentId(request, "name=codex@apparish"),
	]);
	await ready(page);
	await page.evaluate((id) => {
		location.hash = `#/a/${encodeURIComponent(id)}`;
	}, from);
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
});

test("live conversation title and notices stay scoped to selected chat", async ({
	page,
	request,
}) => {
	const [selected, other] = await Promise.all([
		agentId(request, "name=apparish-auth"),
		agentId(request, "name=codex@apparish"),
	]);
	const notice = (data: ServerEvents["sessionNotice"]) =>
		mockRealtime(request, { action: "session-notice", notice: data });
	const go = (id: string) =>
		page.evaluate((id) => {
			location.hash = `#/a/${encodeURIComponent(id)}`;
		}, id);
	const subject = page.locator(".session-conversation-title:visible");
	const toasts = page.locator('.toast[role="status"], [data-sonner-toast]');
	try {
		await ready(page);
		await go(selected);
		await expect(
			page.getByRole("region", { name: "Session apparish-auth" }),
		).toBeVisible();
		await mockRealtime(request, {
			action: "session-title",
			id: selected,
			title: "Provider subject for this chat",
		});
		await expect(subject).toHaveText("Provider subject for this chat");
		await notice({
			agentId: other,
			title: "A different chat warning",
			severity: "warning",
		});
		await notice({
			agentId: selected,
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
		await go(other);
		await expect(subject).toHaveCount(0);
		await go(selected);
		await mockRealtime(request, {
			action: "session-title",
			id: selected,
			title: null,
		});
		await expect(subject).toHaveCount(0);
	} finally {
		await restoreMock(request);
	}
});
