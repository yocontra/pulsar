import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, proveInSheet, test } from "../fixtures.ts";
import { REAL_CONTROL, REAL_LOCAL, realPasskey } from "./helpers.ts";

type Presence = {
	agent: string;
	state?: "pending" | "done" | "error";
	result?: { change?: string; method?: string; code?: string };
};

async function presence(
	request: APIRequestContext,
	start?: string,
	as = "agent",
) {
	const r = start
		? await request.post(
				`${REAL_CONTROL}/presence?as=${as}&login=${encodeURIComponent(start)}`,
			)
		: await request.get(`${REAL_CONTROL}/presence`);
	return (await r.json()) as Presence;
}

async function inlineCard(page: Page, agent: string): Promise<Locator> {
	await page.goto(`${REAL_LOCAL}/#/approval/${encodeURIComponent(agent)}`);
	const card = page.locator(".prompt-inline .interaction-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}

async function answer(page: Page, card: Locator, yes: boolean) {
	await card.getByRole("button", { name: yes ? /^Yes\b/ : /^No\b/ }).click();
	const sheet = page.getByRole("dialog", { name: "Prove Human" });
	await expect(sheet.or(page.locator(".prompt-outcome"))).toBeVisible();
	if (await sheet.isVisible()) await proveInSheet(page);
}

test.describe("presence checks @real", () => {
	test.afterEach(async ({ request }) => {
		await request.delete(`${REAL_CONTROL}/presence`);
	});

	test("an agent's pool change waits for Yes in the app; Prove Human once, then the session answers it @real", async ({
		page,
		request,
		context,
	}) => {
		await realPasskey(page, request, context);
		const { agent } = await presence(request, "first@example.com");
		const card = await inlineCard(page, agent);
		await expect(card).toContainText(
			"Confirm: make first@example.com the pool owner on this tagged node (pulsar mesh)",
		);
		await expect(card).toContainText(
			/Asked by agent asker\S* \(pi\) on studio/,
		);
		expect((await presence(request)).state).toBe("pending");
		await answer(page, card, true);
		await expect.poll(async () => (await presence(request)).state).toBe("done");
		expect((await presence(request)).result).toMatchObject({
			method: "passkey session",
		});
	});

	test("No in the app refuses the change @real", async ({
		page,
		request,
		context,
	}) => {
		await realPasskey(page, request, context);
		const { agent } = await presence(request, "second@example.com");
		const card = await inlineCard(page, agent);
		await expect(card).toContainText("second@example.com");
		await answer(page, card, false);
		await expect
			.poll(async () => (await presence(request)).state)
			.toBe("error");
		expect((await presence(request)).result).toMatchObject({ code: "denied" });
	});

	test("a terminal's pool change shows on the operator in Needs You and opens from there @real", async ({
		page,
		request,
		context,
	}) => {
		await realPasskey(page, request, context);
		await presence(request, "third@example.com", "terminal");
		const needs = page.getByRole("button", {
			name: /Confirm: make third@example\.com the pool owner.*operator on studio/,
		});
		await expect(needs).toBeVisible();
		await needs.click();
		const card = page.locator(".prompt-inline .interaction-card");
		await expect(card).toContainText("Asked by a terminal on studio");
		await answer(page, card, true);
		await expect.poll(async () => (await presence(request)).state).toBe("done");
	});
});
