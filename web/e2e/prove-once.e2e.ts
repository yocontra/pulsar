import type { Browser } from "@e2e-dev/web";
import type { Screen } from "e2e";
import type { AgentsPage } from "../src/api/types.ts";
import {
	agentId,
	describe,
	expect,
	localhostBase,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { apiGet, isPhone, mockRealtime } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

const sheet = (screen: Screen) =>
	screen.getByRole("dialog", { name: "Confirm it's you" });
const ceremonies = (browser: Browser) =>
	browser.evaluate<number>(
		() => (window as unknown as { __ceremonies: number }).__ceremonies,
	);

async function expectProven(browser: Browser, screen: Screen, yes: boolean) {
	await browser.evaluate(() => {
		location.hash = "#/";
		return null;
	});
	if (await isPhone(browser)) await screen.getByTestId("tab-settings").click();
	await expect(
		screen.getByRole("button", { name: /^Confirm it's you: / }).first(),
	).toHaveAttribute(
		"aria-label",
		yes ? /^Confirm it's you: Confirmed/ : /^Confirm it's you: Not confirmed/,
	);
}

async function allowOnce(browser: Browser, baseUrl: string, authId: string) {
	await browser.goto(
		`${localhostBase(baseUrl)}/#/approval/${encodeURIComponent(authId)}`,
	);
	const card = browser.locator(".prompt-inline .approval-card");
	await expect(card).toBeVisible();
	await card
		.getByRole("button", {
			name: /^Allow once( · (?:Face ID|Touch ID|passkey))?$/,
		})
		.click();
}

describe("Prove Human once", { tags: ["phone"] }, () => {
	test.beforeEach(async ({ browser, request, app }) => {
		await resetPasskeys(request);
		await softAuthenticator(browser);
		await browser.addInitScript(() => {
			const w = window as unknown as { __ceremonies: number };
			w.__ceremonies = 0;
			const c = navigator.credentials;
			if (!c) return;
			const wrap =
				(fn: (o?: never) => unknown) =>
				(o?: CredentialRequestOptions | CredentialCreationOptions) => {
					if (o && "publicKey" in o) w.__ceremonies++;
					return fn.call(c, o as never);
				};
			c.get = wrap(c.get) as CredentialsContainer["get"];
			c.create = wrap(c.create) as CredentialsContainer["create"];
		});
		await browser.goto(`${localhostBase(app.baseUrl)}/`);
	});
	test.afterEach(({ request }) => mockRealtime(request, { action: "restore" }));

	test("prove once, then prompt, send, and Stop without a second check", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const authId = await agentId(request, "name=apparish-auth");
		await allowOnce(browser, app.baseUrl, authId);
		await sheet(screen)
			.getByRole("button", { name: /^Prove with/ })
			.click();
		await expect(browser.locator(".prompt-outcome")).toContainText(
			/Allowed once by You · passkey session/,
		);
		expect(await ceremonies(browser)).toBe(1);

		const ompId = await agentId(request, "name=omp@apparish");
		await mockRealtime(request, {
			action: "interaction",
			id: ompId,
			kind: "confirm",
		});
		await browser.goto(
			`${localhostBase(app.baseUrl)}/#/approval/${encodeURIComponent(ompId)}`,
		);
		await browser
			.locator('.interaction-card[data-kind="confirm"]')
			.getByRole("button", { name: /^Yes( · (?:Face ID|Touch ID|passkey))?$/ })
			.click();
		await expect(browser.locator(".prompt-outcome")).toContainText(
			"Confirmed by You",
		);
		await expect(sheet(screen)).toHaveCount(0);

		if (!(await isPhone(browser))) {
			const busy = (
				await apiGet<AgentsPage>(
					request,
					`/api/v1/agents?selector=${encodeURIComponent("status=busy")}&limit=500&sort=name`,
				)
			).items.find((a) => a.canStop && !a.name.startsWith("apparish"))!;
			await browser.goto(
				`${localhostBase(app.baseUrl)}/#/a/${encodeURIComponent(busy.id)}`,
			);
			await screen.getByRole("button", { name: "Stop" }).click();
			await screen
				.getByRole("alertdialog", { name: "Confirm stop" })
				.getByRole("button", { name: "Stop this turn" })
				.click();
			await expect(browser.locator(".toast")).toContainText(busy.name);
		}
		expect(await ceremonies(browser)).toBe(1);
		await expectProven(browser, screen, true);
	});

	test("tabs share proof, reload persists while another tab lives, and sign-out clears all", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const local = localhostBase(app.baseUrl);
		const first = browser.tabs()[0]!;
		await allowOnce(
			browser,
			app.baseUrl,
			await agentId(request, "name=apparish-auth"),
		);
		await sheet(screen)
			.getByRole("button", { name: /^Prove with/ })
			.click();
		const second = await browser.newTab();
		await browser.goto(`${local}/`);
		await expectProven(browser, screen, true);
		await first.activate();
		await browser.reload();
		await expectProven(browser, screen, true);
		await second.activate();
		if (await isPhone(browser))
			await screen.getByTestId("tab-settings").click();
		await screen
			.getByRole("button", { name: /^Confirm it's you: / })
			.first()
			.click();
		await sheet(screen)
			.getByRole("button", { name: "Sign out this device" })
			.click();
		await first.activate();
		await expectProven(browser, screen, false);
		await second.close();
		await browser.reload();
		await expectProven(browser, screen, false);
		expect(
			await browser.evaluate<string | null>(() =>
				localStorage.getItem("pulsar.session"),
			),
		).toBeNull();
	});
});
