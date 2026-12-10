import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	test,
	withPasskey,
} from "./fixtures.ts";
import { contrastFailures, untitledIconControls } from "./ui-audit.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m7-shots";
const H = { "X-Pulsar": "1" };

async function mockPost(
	request: APIRequestContext,
	path: string,
	body: object,
) {
	const res = await request.post(`/api/v1/__mock/${path}`, {
		headers: H,
		data: body,
	});
	expect(res.ok()).toBe(true);
}

async function hitlMap(request: APIRequestContext) {
	const res = await request.get("/api/v1/hitl", { headers: H });
	expect(res.ok()).toBe(true);
	const body = (await res.json()) as {
		items: Array<{ id: string; agentId: string; kind: string }>;
	};
	return Object.fromEntries(body.items.map((x) => [x.id, x]));
}

async function shot(page: Page, name: string, scheme: "light" | "dark") {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
}

test.describe("Milestone 7 HITL & Guardrails (desktop)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
	});

	test("handles choices, sandboxed visual preview, secret release, and guardrails across 1440x900 and 1280x800", async ({
		page,
		request,
		context,
	}) => {
		const hitls = await hitlMap(request);
		const choices = hitls.hitl_choices!;
		const visual = hitls.hitl_visual!;
		const secret = hitls.hitl_secret!;

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`${localhostBase()}/`);
		await withPasskey(page, request, context);

		// 1. Choices HITL card
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
		);
		const choicesCard = page.locator('[data-hitl-id="hitl_choices"]');
		await expect(choicesCard).toBeVisible();
		await expect(choicesCard).toContainText("Recommended");

		await shot(page, "desktop-1440x900-hitl-choices", "light");
		await shot(page, "desktop-1440x900-hitl-choices", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		await choicesCard.getByRole("button", { name: /PostgreSQL/ }).click();
		await choicesCard
			.getByLabel("Custom reply note")
			.fill("Needs read replicas");
		expect(await contrastFailures(page, ".hitl-card *")).toEqual([]);
		expect(await untitledIconControls(page)).toEqual([]);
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
			answer: { choiceIds: ["postgres"], text: "Needs read replicas" },
		});

		// 2. Sandboxed Visual HITL card
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(visual.agentId)}`,
		);
		const visualCard = page.locator('[data-hitl-id="hitl_visual"]');
		await expect(visualCard).toBeVisible();
		const frame = visualCard.locator('iframe[sandbox="allow-scripts"]');
		await expect(frame).toBeVisible();
		await expect(
			frame.contentFrame().getByText("Swarm DAG Pipeline"),
		).toBeVisible();

		await visualCard.getByRole("button", { name: "Expand preview" }).click();
		await expect(frame).toHaveClass(/is-tall/);
		await shot(page, "desktop-1440x900-hitl-visual", "light");
		await shot(page, "desktop-1440x900-hitl-visual", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		await visualCard.getByLabel("Feedback on visual").fill("Ship it");
		await visualCard.getByRole("button", { name: "Approve" }).click();
		await expect(visualCard).toHaveCount(0);
		expect((await hitlMap(request)).hitl_visual).toMatchObject({
			status: "answered",
			answer: { text: "Ship it" },
		});

		// 3. Passkey-gated Secret release HITL card
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(secret.agentId)}`,
		);
		const secretCard = page.locator('[data-hitl-id="hitl_secret"]');
		await expect(secretCard).toBeVisible();
		await expect(secretCard).toContainText("STRIPE_TEST_KEY");
		await shot(page, "desktop-1440x900-hitl-secret", "light");
		await shot(page, "desktop-1440x900-hitl-secret", "dark");
		await page.emulateMedia({ colorScheme: "light" });

		const secretInput = secretCard.getByLabel(
			"Secret value for STRIPE_TEST_KEY",
		);
		await secretInput.fill("sk_test_e2e_secret_99");
		await secretCard
			.getByRole("button", { name: "Release via passkey" })
			.click();
		await expect(
			page
				.locator("[data-sonner-toast]")
				.filter({ hasText: "Released STRIPE_TEST_KEY (0600 file)" }),
		).toBeVisible();
		await expect(secretCard).toHaveCount(0);
		await expect(secretInput).toHaveCount(0);
		expect((await hitlMap(request)).hitl_secret).toMatchObject({
			status: "answered",
			answer: { secretReleased: { name: "STRIPE_TEST_KEY" } },
		});

		// 4. Settings -> Integrations -> Command Guardrails at 1280x800
		await page.setViewportSize({ width: 1280, height: 800 });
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
		await expect(gr).toContainText("drop table");

		await shot(page, "desktop-1280x800-guardrails", "light");
		await shot(page, "desktop-1280x800-guardrails", "dark");
		await page.emulateMedia({ colorScheme: "light" });
		expect(
			await contrastFailures(page, '[data-testid="guardrails-section"] *'),
		).toEqual([]);

		await gr.getByRole("button", { name: "Delete rule drop table" }).click();
		await expect(gr).not.toContainText("drop table");
	});
});
