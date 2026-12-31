import type { Browser } from "@e2e-dev/web";
import type { APIRequest, Locator, Screen } from "e2e";
import { proveInSheet } from "../fixtures.ts";
import { describe, expect, test } from "./fixtures.ts";
import { realPasskey } from "./helpers.ts";

type Presence = {
	agent: string;
	state?: "pending" | "done" | "error";
	result?: { change?: string; method?: string; code?: string };
};

const presence = async (
	request: APIRequest,
	controlUrl: string,
	start?: string,
	as = "agent",
) => {
	const r = await (start
		? request.post(
				`${controlUrl}/presence?as=${as}&login=${encodeURIComponent(start)}`,
			)
		: request.get(`${controlUrl}/presence`));
	return (await r.json()) as Presence;
};

async function inlineCard(
	browser: Browser,
	local: string,
	agent: string,
): Promise<Locator> {
	await browser.goto(`${local}/#/approval/${encodeURIComponent(agent)}`);
	const card = browser.locator(".prompt-inline .interaction-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}

async function answer(
	browser: Browser,
	screen: Screen,
	card: Locator,
	yes: boolean,
) {
	await card.getByRole("button", { name: yes ? /^Yes\b/ : /^No\b/ }).click();
	const sheet = screen.getByRole("dialog", { name: "Confirm it's you" });
	await expect(sheet.or(browser.locator(".prompt-outcome"))).toBeVisible();
	if (await sheet.isVisible()) await proveInSheet(screen);
}

describe("presence checks @real", () => {
	test.afterEach(async ({ request, services }) => {
		await request.delete(`${services.real.controlUrl}/presence`);
	});

	test("agent pool change approves/denies via Prove Human and terminal check opens from Needs You @real", async ({
		browser,
		screen,
		request,
		services,
	}) => {
		const { url, controlUrl } = services.real;
		const local = url.replace("127.0.0.1", "localhost");
		await realPasskey(browser, request, url);
		const first = await presence(request, controlUrl, "first@example.com");
		const card1 = await inlineCard(browser, local, first.agent);
		await expect(card1).toContainText(
			"Confirm: make first@example.com the pool owner on this tagged node (pulsar mesh)",
		);
		await expect(card1).toContainText(
			/Asked by agent asker\S* \(pi\) on studio/,
		);
		expect((await presence(request, controlUrl)).state).toBe("pending");
		await answer(browser, screen, card1, true);
		await expect
			.poll(async () => (await presence(request, controlUrl)).state)
			.toBe("done");
		expect((await presence(request, controlUrl)).result).toMatchObject({
			method: "passkey session",
		});

		const second = await presence(request, controlUrl, "second@example.com");
		const card2 = await inlineCard(browser, local, second.agent);
		await expect(card2).toContainText("second@example.com");
		await answer(browser, screen, card2, false);
		await expect
			.poll(async () => (await presence(request, controlUrl)).state)
			.toBe("error");
		expect((await presence(request, controlUrl)).result).toMatchObject({
			code: "denied",
		});

		await browser.goto(`${local}/#/needs`);
		await presence(request, controlUrl, "third@example.com", "terminal");
		const needs = browser.locator(".needs-list").getByRole("button", {
			name: /^operator, Answer, studio, Confirm: make third@example\.com the pool owner/,
		});
		await expect(needs).toBeVisible();
		await needs.click();
		const card3 = browser.locator(".prompt-inline .interaction-card");
		await expect(card3).toContainText("Asked by a terminal on studio");
		await answer(browser, screen, card3, true);
		await expect
			.poll(async () => (await presence(request, controlUrl)).state)
			.toBe("done");
	});
});
