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
		const choices = hitls.hitl_choices!;
		const visual = hitls.hitl_visual!;
		const secret = hitls.hitl_secret!;

		const vp = phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop;
		const tag = phone ? "duo-626x890" : "desktop-1440x900";
		const auditOpts = phone ? { width: vp.width, errors } : {};
		await page.setViewportSize(vp);
		if (phone) {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else {
			await setupPasskey(page, request, context);
		}

		// 1. Choices HITL card
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
		);
		const root = activeRoot(page);
		const choicesCard = root.locator('[data-hitl-id="hitl_choices"]');
		await expect(choicesCard).toBeVisible();
		if (!phone) await expect(choicesCard).toContainText("Recommended");

		await auditSchemes(page, `${tag}-hitl-choices`, {
			...auditOpts,
			contrastSelector: ".hitl-card *",
		});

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
		await expect(choicesCard).toHaveCount(0);
		expect((await hitlMap(request)).hitl_choices).toMatchObject({
			status: "answered",
			answer: phone
				? { choiceIds: ["sqlite-wal"] }
				: { choiceIds: ["postgres"], text: "Needs read replicas" },
		});

		// 2. Sandboxed Visual HITL card
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(visual.agentId)}`,
		);
		const visualCard = activeRoot(page).locator('[data-hitl-id="hitl_visual"]');
		await expect(visualCard).toBeVisible();
		const frame = visualCard.locator('iframe[sandbox="allow-scripts"]');
		await expect(frame).toBeVisible();
		await expect(
			frame.contentFrame().getByText("Swarm DAG Pipeline"),
		).toBeVisible();
		if (!phone) {
			await visualCard.getByRole("button", { name: "Expand preview" }).click();
			await expect(frame).toHaveClass(/is-tall/);
		}
		await auditSchemes(page, `${tag}-hitl-visual`, auditOpts);
		if (!phone) {
			await visualCard.getByLabel("Feedback on visual").fill("Ship it");
			await visualCard.getByRole("button", { name: "Approve" }).click();
			await expect(visualCard).toHaveCount(0);
			expect((await hitlMap(request)).hitl_visual).toMatchObject({
				status: "answered",
				answer: { text: "Ship it" },
			});
		}

		// 3. Passkey-gated Secret release HITL card
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(secret.agentId)}`,
		);
		const secretCard = activeRoot(page).locator('[data-hitl-id="hitl_secret"]');
		await expect(secretCard).toBeVisible();
		if (!phone) {
			await expect(secretCard).toContainText("STRIPE_TEST_KEY");
			await auditSchemes(page, "desktop-1440x900-hitl-secret");
		}
		const secretInput = secretCard.getByLabel(
			"Secret value for STRIPE_TEST_KEY",
		);
		await secretInput.fill(
			phone ? "sk_duo_secret_123" : "sk_test_e2e_secret_99",
		);
		await secretCard
			.getByRole("button", { name: "Release via passkey" })
			.click();
		await expectToast(page, "Released STRIPE_TEST_KEY (0600 file)");
		await expect(secretCard).toHaveCount(0);
		if (!phone) await expect(secretInput).toHaveCount(0);
		expect((await hitlMap(request)).hitl_secret).toMatchObject({
			status: "answered",
			answer: { secretReleased: { name: "STRIPE_TEST_KEY" } },
		});
	});

	test("renders Guardrails cleanly across viewports", async ({
		page,
		request,
		context,
		browserName,
		errors,
	}) => {
		const phone = isPhone();
		if (phone) {
			skipWithoutWebAuthn(browserName);
			const hitls = await hitlMap(request);
			const choices = hitls.hitl_choices!;
			await resetPasskeys(request);
			await softAuthenticator(page);

			await page.setViewportSize(VIEWPORTS.duoCover);
			await page.goto(
				`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
			);
			await expect(
				topPage(page).locator('[data-hitl-id="hitl_choices"]'),
			).toBeVisible();
			await auditSchemes(page, "duo-466x678-hitl-choices", {
				width: VIEWPORTS.duoCover.width,
				errors,
			});

			await page.setViewportSize(VIEWPORTS.mini);
			await page.goto(`${localhostBase()}/#/settings`);
			const gr = topPage(page).getByTestId("guardrails-section");
			await gr.scrollIntoViewIfNeeded();
			await expect(gr).toBeVisible();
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

			await page.setViewportSize(VIEWPORTS.ipad);
			await expect(gr).toBeVisible();
			await auditSchemes(page, "ipad-820x1180-guardrails", {
				width: VIEWPORTS.ipad.width,
				errors,
			});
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
		await expect(gr).toBeVisible();
		await expect(gr).toContainText("rm -rf /");
		await expect(gr).toContainText("git push --force");

		await gr.getByLabel("Guardrail pattern").fill("drop table");
		await gr.getByLabel("Guardrail match").selectOption("contains");
		await gr.getByLabel("Guardrail action").selectOption("deny");
		await gr.getByLabel("Guardrail reason").fill("No DB drops");
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await proveInSheet(page);
		await expect(gr).toContainText("drop table");

		await auditSchemes(page, "desktop-1280x800-guardrails");
		expect(
			await contrastFailures(page, '[data-testid="guardrails-section"] *'),
		).toEqual([]);
		expect(
			await siblingAlignmentFailures(
				page,
				[
					'[data-testid="guardrails-section"] div:has(> input[aria-label="Guardrail reason"])',
				],
				{ tolerance: 1.5, sameHeight: true },
			),
		).toEqual([]);

		await gr.getByRole("button", { name: "Delete rule drop table" }).click();
		await expect(gr).not.toContainText("drop table");
	});
});
