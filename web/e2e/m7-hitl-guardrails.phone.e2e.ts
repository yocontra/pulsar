import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

const SHOTS =
	"/Users/contra/.gemini/antigravity-cli/brain/d11f3f3e-9472-437f-8445-59c8b80b98bf/scratch/m7-shots";
const H = { "X-Pulsar": "1" };

const top = (page: Page) =>
	page.locator("ion-nav > .ion-page:not(.ion-page-hidden)").last();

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

async function shotAndCheckOverflow(
	page: Page,
	width: number,
	name: string,
	scheme: "light" | "dark",
	errors: string[],
) {
	mkdirSync(SHOTS, { recursive: true });
	await page.emulateMedia({ colorScheme: scheme });
	const scrollWidth = await page.evaluate(
		() => document.documentElement.scrollWidth,
	);
	expect(scrollWidth).toBeLessThanOrEqual(width);
	const before = errors.filter((e) =>
		/^Refused to apply a stylesheet/.test(e),
	).length;
	await page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
	// WebKit screenshots inject Playwright's own stylesheet, which the CSP refuses.
	let drop =
		errors.filter((e) => /^Refused to apply a stylesheet/.test(e)).length -
		before;
	for (let i = errors.length - 1; i >= 0 && drop > 0; i--) {
		if (/^Refused to apply a stylesheet/.test(errors[i] ?? "")) {
			errors.splice(i, 1);
			drop--;
		}
	}
}

test.describe("Milestone 7 HITL & Guardrails (phone, Duo & iPad)", () => {
	test.afterEach(async ({ request }) => {
		await mockPost(request, "realtime", { action: "restore" });
	});

	test("operates choices, visual preview, secret release on iPhone Duo unfolded (626x890)", async ({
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

		await page.setViewportSize({ width: 626, height: 890 });
		await resetPasskeys(request);
		await softAuthenticator(page);

		// 1. Choices on Duo
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
		);
		const choicesCard = top(page).locator('[data-hitl-id="hitl_choices"]');
		await expect(choicesCard).toBeVisible();
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-hitl-choices",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-hitl-choices",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });

		await choicesCard.getByRole("button", { name: /SQLite WAL/ }).click();
		expect(await contrastFailures(page, ".hitl-card *")).toEqual([]);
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
		const visualCard = top(page).locator('[data-hitl-id="hitl_visual"]');
		await expect(visualCard).toBeVisible();
		const frame = visualCard.locator('iframe[sandbox="allow-scripts"]');
		await expect(
			frame.contentFrame().getByText("Swarm DAG Pipeline"),
		).toBeVisible();
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-hitl-visual",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			626,
			"duo-626x890-hitl-visual",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });

		// 3. Secret release on Duo
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(secret.agentId)}`,
		);
		const secretCard = top(page).locator('[data-hitl-id="hitl_secret"]');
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

	test("renders Guardrails & HITL cleanly on Duo cover (466), iPhone 13 mini (375), and iPad (820)", async ({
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
		await page.setViewportSize({ width: 466, height: 678 });
		await page.goto(
			`${localhostBase()}/#/a/${encodeURIComponent(choices.agentId)}`,
		);
		await expect(
			top(page).locator('[data-hitl-id="hitl_choices"]'),
		).toBeVisible();
		await shotAndCheckOverflow(
			page,
			466,
			"duo-466x678-hitl-choices",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			466,
			"duo-466x678-hitl-choices",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });

		// 2. iPhone 13 mini (375x812) Settings Guardrails
		await page.setViewportSize({ width: 375, height: 812 });
		await page.goto(`${localhostBase()}/#/settings`);
		const p = top(page);
		const gr = p.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		await expect(gr).toBeVisible();
		await gr.getByLabel("Guardrail pattern").fill("mkfs");
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await proveInSheet(page);
		await expect(gr).toContainText("mkfs");

		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-guardrails",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			375,
			"mini-375x812-guardrails",
			"dark",
			errors,
		);
		await page.emulateMedia({ colorScheme: "light" });
		expect(
			await contrastFailures(page, ".ion-page:not(.ion-page-hidden) *"),
		).toEqual([]);

		// 3. iPad (820x1180) Settings Guardrails
		await page.setViewportSize({ width: 820, height: 1180 });
		await expect(gr).toBeVisible();
		await shotAndCheckOverflow(
			page,
			820,
			"ipad-820x1180-guardrails",
			"light",
			errors,
		);
		await shotAndCheckOverflow(
			page,
			820,
			"ipad-820x1180-guardrails",
			"dark",
			errors,
		);
	});
});
