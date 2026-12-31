import type { Page } from "@playwright/test";
import type { AgentsPage } from "../src/api/types.ts";
import {
	addAuthenticator,
	agentId,
	expect,
	localhostBase,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { apiGet, mockRealtime } from "./helpers.ts";

const phone = () => test.info().project.name.endsWith("phone");
const sheet = (page: Page) =>
	page.getByRole("dialog", { name: "Confirm it's you" });
const ceremonies = (page: Page) =>
	page.evaluate(
		() => (window as unknown as { __ceremonies: number }).__ceremonies,
	);

async function expectProven(page: Page, yes: boolean) {
	await page.evaluate(() => (location.hash = "#/"));
	if (phone()) await page.getByTestId("tab-settings").click();
	await expect(
		page.getByRole("button", { name: /^Confirm it's you: / }).first(),
	).toHaveAttribute(
		"aria-label",
		yes ? /^Confirm it's you: Confirmed/ : /^Confirm it's you: Not confirmed/,
	);
}

async function allowOnce(page: Page, authId: string) {
	await page.goto(
		`${localhostBase()}/#/approval/${encodeURIComponent(authId)}`,
	);
	const card = page.locator(".prompt-inline .approval-card");
	await expect(card).toBeVisible();
	await card
		.getByRole("button", {
			name: /^Allow once( · (?:Face ID|Touch ID|passkey))?$/,
		})
		.click();
}

test.describe("Prove Human once", () => {
	test.beforeEach(async ({ page, request, context }) => {
		await resetPasskeys(request);
		await context.addInitScript(() => {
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
		await page.goto(`${localhostBase()}/`);
		await addAuthenticator(page, context);
	});
	test.afterEach(({ request }) => mockRealtime(request, { action: "restore" }));

	test("prove once, then prompt, send, and Stop without a second check", async ({
		page,
		request,
	}) => {
		const authId = await agentId(request, "name=apparish-auth");
		await allowOnce(page, authId);
		await sheet(page)
			.getByRole("button", { name: /^Prove with/ })
			.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Allowed once by You · passkey session/,
		);
		expect(await ceremonies(page)).toBe(1);

		const ompId = await agentId(request, "name=omp@apparish");
		await mockRealtime(request, {
			action: "interaction",
			id: ompId,
			kind: "confirm",
		});
		await page.goto(
			`${localhostBase()}/#/approval/${encodeURIComponent(ompId)}`,
		);
		await page
			.locator('.interaction-card[data-kind="confirm"]')
			.getByRole("button", { name: /^Yes( · (?:Face ID|Touch ID|passkey))?$/ })
			.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Confirmed by You",
		);
		await expect(sheet(page)).toHaveCount(0);

		if (!phone()) {
			const busy = (
				await apiGet<AgentsPage>(
					request,
					`/api/v1/agents?selector=${encodeURIComponent("status=busy")}&limit=500&sort=name`,
				)
			).items.find((a) => a.canStop && !a.name.startsWith("apparish"))!;
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(busy.id)}`);
			await page.getByRole("button", { name: "Stop", exact: true }).click();
			await page
				.getByRole("alertdialog", { name: "Confirm stop" })
				.getByRole("button", { name: "Stop this turn" })
				.click();
			await expect(page.locator(".toast")).toContainText(busy.name);
		}
		expect(await ceremonies(page)).toBe(1);
		await expectProven(page, true);
	});

	test("tabs share proof, reload persists while another tab lives, and sign-out clears all", async ({
		page,
		context,
		request,
	}) => {
		await allowOnce(page, await agentId(request, "name=apparish-auth"));
		await sheet(page)
			.getByRole("button", { name: /^Prove with/ })
			.click();
		const second = await context.newPage();
		await second.goto(`${localhostBase()}/`);
		await addAuthenticator(second, context);
		await expectProven(second, true);
		await page.reload();
		await expectProven(page, true);
		if (phone()) await second.getByTestId("tab-settings").click();
		await second
			.getByRole("button", { name: /^Confirm it's you: / })
			.first()
			.click();
		await sheet(second)
			.getByRole("button", { name: "Sign out this device" })
			.click();
		await page.bringToFront();
		await expectProven(page, false);
		await second.close();
		await page.reload();
		await expectProven(page, false);
		expect(
			await page.evaluate(() => localStorage.getItem("pulsar.session")),
		).toBeNull();
	});
});

test.describe("proof prompt", () => {
	test.use({ proveSends: true });
	test("a message cannot go out unproven while the passkey prompt is open", async ({
		page,
		request,
		context,
	}) => {
		await resetPasskeys(request);
		await context.addInitScript(() => {
			const c = navigator.credentials;
			if (!c) return;
			c.get = () => new Promise(() => {});
			c.create = () => new Promise(() => {});
		});
		const id = await agentId(
			request,
			"name=codex@apparish branch=feat/billing",
		);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		await page.locator(".composer-input").last().fill("not proven yet");
		await page.keyboard.press("ControlOrMeta+Enter");
		const skip = sheet(page).getByRole("button", {
			name: "Send without proving",
		});
		await expect(skip).toBeEnabled();
		await sheet(page)
			.getByRole("button", { name: "Prove with passkey" })
			.click();
		await expect(sheet(page).getByRole("status")).toContainText(
			"Waiting for your passkey",
		);
		await expect(skip).toBeDisabled();
	});
});
