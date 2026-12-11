import type { APIRequestContext } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	activeRoot,
	apiGet,
	auditSchemes,
	expectToast,
	isPhone,
	restoreMock,
	setupPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import {
	contrastFailures,
	siblingAlignmentFailures,
	untitledIconControls,
} from "./ui-audit.ts";

async function hitlMap(request: APIRequestContext) {
	const body = await apiGet<{
		items: Array<{ id: string; agentId: string; kind: string }>;
	}>(request, "/api/v1/hitl");
	return Object.fromEntries(body.items.map((x) => [x.id, x]));
}

test.describe("HITL cards & command guardrails", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("operates choices, visual preview, and secret release", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		const hitls = await hitlMap(request);
		const {
			hitl_choices: choices,
			hitl_visual: visual,
			hitl_secret: secret,
		} = hitls;
		const vp = phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop;
		const auditOpts = phone ? { width: vp.width, errors } : {};
		await page.setViewportSize(vp);
		if (phone) {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else {
			await setupPasskey(page, request, context);
		}

		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices!.agentId)}`,
		);
		const choicesCard = activeRoot(page).locator(
			'[data-hitl-id="hitl_choices"]',
		);
		await expect(choicesCard).toBeVisible();
		await auditSchemes(
			page,
			`${phone ? "duo-626x890" : "desktop-1440x900"}-hitl-choices`,
			{ ...auditOpts, contrastSelector: ".hitl-card *" },
		);
		await choicesCard
			.getByRole("button", { name: phone ? /SQLite WAL/ : /PostgreSQL/ })
			.click();
		if (!phone) {
			await choicesCard
				.getByLabel("Custom reply note")
				.fill("Needs read replicas");
			expect(await untitledIconControls(page)).toEqual([]);
			expect(
				await siblingAlignmentFailures(page, [".hitl-head", ".hitl-actions"], {
					tolerance: 1.5,
					sameHeight: true,
				}),
			).toEqual([]);
		}
		await choicesCard.getByRole("button", { name: "Send answer" }).click();
		await proveInSheet(page);
		await expectToast(page, "Sent HITL response");
		expect((await hitlMap(request)).hitl_choices).toMatchObject({
			status: "answered",
		});

		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(visual!.agentId)}`,
		);
		const visualCard = activeRoot(page).locator('[data-hitl-id="hitl_visual"]');
		const frame = visualCard.locator('iframe[sandbox="allow-scripts"]');
		await expect(
			frame.contentFrame().getByText("Swarm DAG Pipeline"),
		).toBeVisible();
		if (!phone) {
			await visualCard.getByRole("button", { name: "Expand preview" }).click();
			await expect(frame).toHaveClass(/is-tall/);
			await visualCard.getByLabel("Feedback on visual").fill("Ship it");
			await visualCard.getByRole("button", { name: "Approve" }).click();
			await expect(visualCard).toHaveCount(0);
		}

		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(secret!.agentId)}`,
		);
		const secretCard = activeRoot(page).locator('[data-hitl-id="hitl_secret"]');
		await secretCard
			.getByLabel("Secret value for STRIPE_TEST_KEY")
			.fill("sk_test_e2e_secret_99");
		await secretCard
			.getByRole("button", { name: "Release via passkey" })
			.click();
		await expectToast(page, "Released STRIPE_TEST_KEY (0600 file)");
		expect((await hitlMap(request)).hitl_secret).toMatchObject({
			status: "answered",
		});
	});

	test("renders Guardrails cleanly and adds/deletes rules", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) {
			skipWithoutWebAuthn(browserName);
			await resetPasskeys(request);
			await softAuthenticator(page);
			await page.setViewportSize(VIEWPORTS.mini);
			await page.goto(`${localhostBase()}/#/settings`);
			const gr = topPage(page).getByTestId("guardrails-section");
			await gr.scrollIntoViewIfNeeded();
			await gr.getByLabel("Guardrail pattern").fill("mkfs");
			await gr.getByRole("button", { name: "Add guardrail" }).click();
			await proveInSheet(page);
			await expect(gr).toContainText("mkfs");
			await auditSchemes(page, "mini-375x812-guardrails", {
				width: VIEWPORTS.mini.width,
				errors,
			});
			expect(
				await contrastFailures(page, ".ion-page:not(.ion-page-hidden) *"),
			).toEqual([]);
			return;
		}
		await page.setViewportSize(VIEWPORTS.laptop);
		await setupPasskey(page, request, context);
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Integrations" })
			.click();
		const gr = page.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		await expect(gr).toContainText("rm -rf /");
		await gr.getByLabel("Guardrail pattern").fill("drop table");
		await gr.getByLabel("Guardrail match").selectOption("contains");
		await gr.getByLabel("Guardrail action").selectOption("deny");
		await gr.getByLabel("Guardrail reason").fill("No DB drops");
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await proveInSheet(page);
		await expect(gr).toContainText("drop table");
		expect(
			await contrastFailures(page, '[data-testid="guardrails-section"] *'),
		).toEqual([]);
		await gr.getByRole("button", { name: "Delete rule drop table" }).click();
		await expect(gr).not.toContainText("drop table");
	});
});
