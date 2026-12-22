import type { APIRequestContext } from "@playwright/test";
import { expect, localhostBase, proveInSheet, test } from "./fixtures.ts";
import {
	activeRoot,
	apiGet,
	expectNoHorizontalOverflow,
	expectToast,
	isPhone,
	restoreMock,
	setupPlatformPasskey,
	skipWithoutWebAuthn,
	topPage,
	VIEWPORTS,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const hitlMap = async (request: APIRequestContext) =>
	Object.fromEntries(
		(
			await apiGet<{
				items: Array<{ id: string; agentId: string; kind: string }>;
			}>(request, "/api/v1/hitl")
		).items.map((x) => [x.id, x]),
	);

test.describe("HITL cards & command guardrails", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("operates choices, visual preview, and secret release", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone) skipWithoutWebAuthn(browserName);
		const {
			hitl_choices: choices,
			hitl_visual: visual,
			hitl_secret: secret,
		} = await hitlMap(request);
		await page.setViewportSize(phone ? VIEWPORTS.duoInner : VIEWPORTS.desktop);
		await setupPlatformPasskey(page, request, context);

		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices!.agentId)}`,
		);
		const choicesCard = activeRoot(page).locator(
			'[data-hitl-id="hitl_choices"]',
		);
		expect(await contrastFailures(page, ".hitl-card *")).toEqual([]);
		await choicesCard
			.getByRole("button", { name: phone ? /SQLite WAL/ : /PostgreSQL/ })
			.click();
		if (!phone)
			await choicesCard
				.getByLabel("Custom reply note")
				.fill("Needs read replicas");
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
		if (phone) skipWithoutWebAuthn(browserName);
		await page.setViewportSize(phone ? VIEWPORTS.mini : VIEWPORTS.laptop);
		await setupPlatformPasskey(page, request, context);
		// The first load fails: the list must not read as empty, and Add must wait.
		let failLoad = true;
		await page.route("**/settings/guardrails*", (route) => {
			if (!failLoad || route.request().method() !== "GET")
				return route.fallback();
			failLoad = false;
			return route.abort();
		});
		if (phone) {
			await page.goto(`${localhostBase()}/#/settings`);
			await page.getByRole("button", { name: "Integrations & AI" }).click();
		} else {
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Integrations" })
				.click();
		}
		const gr = (phone ? topPage(page) : page).getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		const rule = phone ? "mkfs" : "drop table";
		await gr.getByLabel("Guardrail pattern").fill(rule);
		await expect(gr).toContainText("Could not load command guardrails.");
		await expect(
			gr.getByRole("button", { name: "Add guardrail" }),
		).toBeDisabled();
		// The aborted request is the only console error allowed here.
		expect(
			errors.filter((e) => !/Failed to load resource|Load failed/.test(e)),
		).toEqual([]);
		errors.length = 0;
		await gr.getByRole("button", { name: "Retry" }).click();
		await expect(gr).not.toContainText("Could not load");
		if (!phone) {
			await expect(gr).toContainText("rm -rf /");
			await gr.getByLabel("Guardrail match").selectOption("contains");
			await gr.getByLabel("Guardrail action").selectOption("deny");
			await gr.getByLabel("Guardrail reason").fill("No DB drops");
		}
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await proveInSheet(page);
		await expect(gr).toContainText(rule);
		if (phone) await expectNoHorizontalOverflow(page, VIEWPORTS.mini.width);
		expect(
			await contrastFailures(
				page,
				phone
					? ".ion-page:not(.ion-page-hidden) *"
					: '[data-testid="guardrails-section"] *',
			),
		).toEqual([]);
		await gr.getByRole("button", { name: `Delete rule ${rule}` }).click();
		await expect(gr).not.toContainText(rule);
	});
});
