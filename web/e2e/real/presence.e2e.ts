import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, proveInSheet, test } from "../fixtures.ts";
import { REAL_CONTROL, REAL_LOCAL, realPasskey } from "./helpers.ts";

type Presence = {
	agent: string;
	state?: "pending" | "done" | "error";
	result?: { change?: string; method?: string; code?: string };
};

const presence = async (
	request: APIRequestContext,
	start?: string,
	as = "agent",
) => {
	const r = await (start
		? request.post(
				`${REAL_CONTROL}/presence?as=${as}&login=${encodeURIComponent(start)}`,
			)
		: request.get(`${REAL_CONTROL}/presence`));
	return (await r.json()) as Presence;
};

async function inlineCard(page: Page, agent: string): Promise<Locator> {
	await page.goto(`${REAL_LOCAL}/#/approval/${encodeURIComponent(agent)}`);
	const card = page.locator(".prompt-inline .interaction-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}

async function answer(page: Page, card: Locator, yes: boolean) {
	await card.getByRole("button", { name: yes ? /^Yes\b/ : /^No\b/ }).click();
	const sheet = page.getByRole("dialog", { name: "Confirm it's you" });
	await expect(sheet.or(page.locator(".prompt-outcome"))).toBeVisible();
	if (await sheet.isVisible()) await proveInSheet(page);
}

test.describe("presence checks @real", () => {
	test.afterEach(({ request }) => request.delete(`${REAL_CONTROL}/presence`));

	test("agent pool change approves/denies via Prove Human and terminal check opens from Needs You @real", async ({
		page,
		request,
		context,
	}) => {
		await realPasskey(page, request, context);
		const first = await presence(request, "first@example.com");
		const card1 = await inlineCard(page, first.agent);
		await expect(card1).toContainText(
			"Confirm: make first@example.com the pool owner on this tagged node (pulsar mesh)",
		);
		await expect(card1).toContainText(
			/Asked by agent asker\S* \(pi\) on studio/,
		);
		expect((await presence(request)).state).toBe("pending");
		await answer(page, card1, true);
		await expect.poll(async () => (await presence(request)).state).toBe("done");
		expect((await presence(request)).result).toMatchObject({
			method: "passkey session",
		});

		const second = await presence(request, "second@example.com");
		const card2 = await inlineCard(page, second.agent);
		await expect(card2).toContainText("second@example.com");
		await answer(page, card2, false);
		await expect
			.poll(async () => (await presence(request)).state)
			.toBe("error");
		expect((await presence(request)).result).toMatchObject({ code: "denied" });

		await page.goto(`${REAL_LOCAL}/#/needs`);
		await presence(request, "third@example.com", "terminal");
		const needs = page.locator(".needs-list").getByRole("button", {
			name: /^operator, Answer, studio, Confirm: make third@example\.com the pool owner/,
		});
		await expect(needs).toBeVisible();
		await needs.click();
		const card3 = page.locator(".prompt-inline .interaction-card");
		await expect(card3).toContainText("Asked by a terminal on studio");
		await answer(page, card3, true);
		await expect.poll(async () => (await presence(request)).state).toBe("done");
	});
});
