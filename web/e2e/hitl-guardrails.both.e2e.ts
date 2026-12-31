import type { APIRequestContext } from "@playwright/test";
import {
	expect,
	localhostBase,
	proveInSheet,
	ready,
	test,
} from "./fixtures.ts";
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
	withMockSession,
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
			await page.getByRole("button", { name: "Agent control" }).click();
		} else {
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page
				.getByRole("navigation", { name: "Settings sections" })
				.getByRole("button", { name: "Agent control" })
				.click();
		}
		// The phone has the list on the Agent control page; a rule and the form
		// for a new one are pages under it.
		const gr = page.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		const rule = phone ? "mkfs" : "drop table";
		await expect(gr).toContainText("Couldn't load the guardrails.");
		if (!phone) await expect(gr.getByLabel("Guardrail pattern")).toBeDisabled();
		await expect(
			gr.getByRole("button", { name: "Add guardrail" }),
		).toBeDisabled();
		// The aborted request is the only console error allowed here.
		expect(
			errors.filter((e) => !/Failed to load resource|Load failed/.test(e)),
		).toEqual([]);
		errors.length = 0;
		await gr.getByRole("button", { name: "Try again" }).click();
		await expect(gr).not.toContainText("Couldn't load");
		if (phone) {
			await gr.getByRole("button", { name: "Add guardrail" }).click();
			await expect(page).toHaveURL(/#\/settings\/control%3Aguardrail%3Anew$/);
			await topPage(page).getByLabel("Guardrail pattern").fill(rule);
			await topPage(page)
				.getByRole("button", { name: "Add guardrail" })
				.click();
		} else {
			await gr.getByLabel("Guardrail pattern").fill(rule);
			await expect(gr).toContainText("rm -rf /");
			await gr.getByLabel("Guardrail match").selectOption("contains");
			await gr.getByLabel("Guardrail action").selectOption("deny");
			await gr.getByLabel("Guardrail reason").fill("No DB drops");
			await gr.getByRole("button", { name: "Add guardrail" }).click();
		}
		await proveInSheet(page);
		// The phone goes back to the list when the rule is saved.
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
		// On the phone Delete is on the page of the rule.
		if (phone)
			await gr.getByRole("button", { name: `Guardrail ${rule}` }).click();
		await page.getByRole("button", { name: `Delete rule ${rule}` }).click();
		// Delete asks first; the rule stays until the confirm.
		await expect(gr).toContainText(rule);
		await page.getByRole("button", { name: "Delete guardrail" }).click();
		await expect(gr).not.toContainText(rule);
		// The page of the deleted rule closes.
		if (phone) await expect(page).toHaveURL(/#\/settings\/control(%3A|:)?$/);
	});

	test("a failed guardrails load shows an error and locks the form", async ({
		page,
		errors,
	}) => {
		test.skip(isPhone(), "one component on both shells; desktop has the URL");
		let fail = true;
		await page.route("**/api/v1/settings/guardrails", (route) =>
			fail && route.request().method() === "GET"
				? route.fulfill({ status: 500, body: "{}" })
				: route.fallback(),
		);
		await ready(page);
		await page.evaluate(() => (location.hash = "#/settings/control"));
		const gr = page.getByTestId("guardrails-section");
		const retry = gr.getByRole("button", { name: "Try again" });
		await expect(retry).toBeVisible();
		await expect(gr).not.toContainText("No guardrails yet.");
		await expect(gr.getByLabel("Guardrail pattern")).toBeDisabled();
		await expect(
			gr.getByRole("button", { name: "Add guardrail" }),
		).toBeDisabled();
		// The failed request is the only console error allowed here.
		expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual(
			[],
		);
		errors.length = 0;
		fail = false;
		await retry.click();
		await expect(gr).toContainText("rm -rf /");
		await expect(gr.getByLabel("Guardrail pattern")).toBeEnabled();

		// The section is in the URL, and a nav click changes it.
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Appearance" })
			.click();
		await expect(page).toHaveURL(/#\/settings\/appearance$/);
		await expect(
			page.locator('section[aria-labelledby="set-appearance"]'),
		).toBeVisible();
	});
});

test("a guardrail that is not saved keeps its text", async ({
	page,
	request,
	errors,
}) => {
	test.skip(isPhone(), "the phone page keeps the text");
	let fail = true;
	await page.route("**/api/v1/settings/guardrails", (route) =>
		fail && route.request().method() === "PUT"
			? route.fulfill({ status: 500, body: "{}" })
			: route.fallback(),
	);
	await withMockSession(page, request);
	await page.evaluate(() => (location.hash = "#/settings/control"));
	const gr = page.getByTestId("guardrails-section");
	const pattern = gr.getByLabel("Guardrail pattern");
	await pattern.fill("shutdown now");
	await gr.getByLabel("Guardrail reason").fill("Keep it on");
	await gr.getByRole("button", { name: "Add guardrail" }).click();
	await expectToast(page, "Couldn't save the guardrails.");
	await expect(pattern).toHaveValue("shutdown now");
	await expect(gr.getByLabel("Guardrail reason")).toHaveValue("Keep it on");
	fail = false;
	await gr.getByRole("button", { name: "Add guardrail" }).click();
	await expect(gr.getByText("shutdown now")).toBeVisible();
	await expect(pattern).toHaveValue("");
	const rest = errors.filter((e) => !/status of 500/.test(e));
	errors.splice(0, errors.length, ...rest);
});
