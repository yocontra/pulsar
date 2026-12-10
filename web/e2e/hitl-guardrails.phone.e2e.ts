import type { APIRequestContext } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	auditViewport,
	H,
	restoreMock,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

async function hitlMap(request: APIRequestContext) {
	const res = await request.get("/api/v1/hitl", { headers: H });
	expect(res.ok()).toBe(true);
	const body = (await res.json()) as {
		items: Array<{ id: string; agentId: string; kind: string }>;
	};
	return Object.fromEntries(body.items.map((x) => [x.id, x]));
}

test.describe("HITL cards & command guardrails (phone, Duo & iPad)", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("operates choices, visual preview, secret release on Duo unfolded (626x890)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		const hitls = await hitlMap(request);
		const choices = hitls.hitl_choices!;
		const visual = hitls.hitl_visual!;
		const secret = hitls.hitl_secret!;

		await page.setViewportSize(VIEWPORTS.duoInner);
		await resetPasskeys(request);
		await softAuthenticator(page);

		// 1. Choices on Duo
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
		);
		const choicesCard = topPage(page).locator('[data-hitl-id="hitl_choices"]');
		await expect(choicesCard).toBeVisible();
		await auditViewport(page, "duo-626x890-hitl-choices", {
			width: VIEWPORTS.duoInner.width,
			scheme: "light",
			errors,
			contrastSelector: ".hitl-card *",
		});
		await auditViewport(page, "duo-626x890-hitl-choices", {
			width: VIEWPORTS.duoInner.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		await choicesCard.getByRole("button", { name: /SQLite WAL/ }).click();
		await choicesCard.getByRole("button", { name: "Send answer" }).click();
		await proveInSheet(page);
		await expect(
			page
				.locator("[data-sonner-toast]")
				.filter({ hasText: "Sent HITL response" }),
		).toBeVisible();
		await expect(choicesCard).toHaveCount(0);
		expect((await hitlMap(request)).hitl_choices).toMatchObject({
			status: "answered",
			answer: { choiceIds: ["sqlite-wal"] },
		});

		// 2. Visual preview on Duo
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(visual.agentId)}`,
		);
		const visualCard = topPage(page).locator('[data-hitl-id="hitl_visual"]');
		await expect(visualCard).toBeVisible();
		const frame = visualCard.locator('iframe[sandbox="allow-scripts"]');
		await expect(
			frame.contentFrame().getByText("Swarm DAG Pipeline"),
		).toBeVisible();
		await auditViewport(page, "duo-626x890-hitl-visual", {
			width: VIEWPORTS.duoInner.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-626x890-hitl-visual", {
			width: VIEWPORTS.duoInner.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		// 3. Secret release on Duo
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(secret.agentId)}`,
		);
		const secretCard = topPage(page).locator('[data-hitl-id="hitl_secret"]');
		await expect(secretCard).toBeVisible();
		await secretCard
			.getByLabel("Secret value for STRIPE_TEST_KEY")
			.fill("sk_duo_secret_123");
		await secretCard
			.getByRole("button", { name: "Release via passkey" })
			.click();
		await expect(
			page
				.locator("[data-sonner-toast]")
				.filter({ hasText: "Released STRIPE_TEST_KEY (0600 file)" }),
		).toBeVisible();
		await expect(secretCard).toHaveCount(0);
		expect((await hitlMap(request)).hitl_secret).toMatchObject({
			status: "answered",
			answer: { secretReleased: { name: "STRIPE_TEST_KEY" } },
		});
	});

	test("renders Guardrails & HITL cleanly on Duo cover (466), mini (375), and iPad (820)", async ({
		page,
		request,
		browserName,
		errors,
	}) => {
		test.skip(
			process.platform === "linux" && browserName === "webkit",
			"no WebAuthn in Linux WebKit",
		);
		const hitls = await hitlMap(request);
		const choices = hitls.hitl_choices!;

		await resetPasskeys(request);
		await softAuthenticator(page);

		// 1. Duo cover (466x678) HITL Choices
		await page.setViewportSize(VIEWPORTS.duoCover);
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
		);
		await expect(
			topPage(page).locator('[data-hitl-id="hitl_choices"]'),
		).toBeVisible();
		await auditViewport(page, "duo-466x678-hitl-choices", {
			width: VIEWPORTS.duoCover.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "duo-466x678-hitl-choices", {
			width: VIEWPORTS.duoCover.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });

		// 2. iPhone 13 mini (375x812) Settings Guardrails
		await page.setViewportSize(VIEWPORTS.mini);
		await page.goto(`${localhostBase()}/#/settings`);
		const p = topPage(page);
		const gr = p.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		await expect(gr).toBeVisible();
		await gr.getByLabel("Guardrail pattern").fill("mkfs");
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await proveInSheet(page);
		await expect(gr).toContainText("mkfs");

		await auditViewport(page, "mini-375x812-guardrails", {
			width: VIEWPORTS.mini.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "mini-375x812-guardrails", {
			width: VIEWPORTS.mini.width,
			scheme: "dark",
			errors,
		});
		await page.emulateMedia({ colorScheme: "light" });
		expect(
			await contrastFailures(page, ".ion-page:not(.ion-page-hidden) *"),
		).toEqual([]);

		// 3. iPad (820x1180) Settings Guardrails
		await page.setViewportSize(VIEWPORTS.ipad);
		await expect(gr).toBeVisible();
		await auditViewport(page, "ipad-820x1180-guardrails", {
			width: VIEWPORTS.ipad.width,
			scheme: "light",
			errors,
		});
		await auditViewport(page, "ipad-820x1180-guardrails", {
			width: VIEWPORTS.ipad.width,
			scheme: "dark",
			errors,
		});
	});
});
