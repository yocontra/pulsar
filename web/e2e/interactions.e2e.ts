import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { Approval, AttentionList } from "../../src/http/wire.ts";
import {
	addAuthenticator,
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	allow409,
	apiGet,
	H,
	mockRealtime,
	setupPlatformPasskey,
} from "./helpers.ts";

const change = mockRealtime;
async function open(page: Page, agent: string): Promise<Locator> {
	await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(agent)}`);
	const card = page.locator(".prompt-inline .interaction-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}
const addFixture = (r: APIRequestContext, name: string) =>
	change<{ id: string }>(r, {
		action: "add-agent",
		name,
		harness: "claude",
	}).then((x) => x.id);

test.describe("interactions", () => {
	test.afterEach(async ({ page, request }) => {
		try {
			if (!page.isClosed()) await page.goto("about:blank");
		} finally {
			await change(request, { action: "restore" });
		}
	});

	test("server approval waits before provider confirms and Needs You groups requests", async ({
		page,
		request,
		context,
	}) => {
		await resetPasskeys(request);
		await page.goto(localhostBase());
		await addAuthenticator(page, context);
		const { id } = await change(request, {
			action: "add-agent",
			name: "Provider approval fixture",
			harness: "opencode",
		});
		await change(request, { action: "needs-you", id });
		const approval = (
			await apiGet<AttentionList>(request, "/api/v1/attention")
		).items.find((i) => i.approval?.agentId === id)!.approval!;
		const path = `/api/v1/approvals/${encodeURIComponent(approval.requestId)}/decide`;
		let decision:
			| { data: unknown; headers: Record<string, string> }
			| undefined;
		await page.route(`**${path}`, async (route) => {
			decision = {
				data: route.request().postDataJSON(),
				headers: route.request().headers(),
			};
			await route.fulfill({
				json: {
					won: true,
					approval: {
						...approval,
						state: "awaiting-provider",
						outcome: "Answer submitted. Waiting for provider confirmation.",
					},
				},
			});
		});
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id!)}`);
		await page
			.locator(".prompt-inline .approval-card")
			.getByRole("button", { name: /allow once/i })
			.click();
		await proveInSheet(page);
		const outcome = page.locator(".prompt-outcome");
		await expect(outcome).toContainText("Waiting for provider confirmation.");
		expect(
			(await request.post(`${localhostBase()}${path}`, decision!)).ok(),
		).toBe(true);
		await expect(outcome).toContainText(/Allowed once by/);
	});

	test("Needs You groups requests and cross-agent flow", async ({
		page,
		request,
		context,
	}) => {
		await change(request, { action: "restore" });
		const [question, permission, plan, parent] = [
			await agentId(request, "name=apparish-auth"),
			await addFixture(request, "Permission fixture"),
			await addFixture(request, "Plan fixture"),
			await addFixture(request, "Reported parent"),
		];
		await change(request, { action: "needs-you", id: permission });
		await change(request, { action: "interaction", id: plan, kind: "plan" });
		await change(request, {
			action: "interaction",
			id: question,
			kind: "question",
			summaryId: parent,
		});
		await setupPlatformPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/needs`);
		const needs = page.locator(".needs-list").or(page.getByTestId("needs"));
		for (const name of ["Permissions", "Plans", "Questions"])
			await expect(
				needs
					.getByRole("heading", { name, exact: true })
					.or(needs.getByRole("region", { name, exact: true })),
			).toBeVisible();
		await needs
			// The phone row starts with the action, the desktop row with the agent.
			.getByRole("button", {
				name: /^Answer, .*Reported parent|^Reported parent, Answer, /,
			})
			.click();
		const card = page.locator(".prompt-inline .interaction-card");
		await card.getByRole("radio", { name: /OAuth/ }).check();
		await card.getByRole("checkbox", { name: /staging/ }).check();
		await card.getByRole("button", { name: /^Send answer/ }).click();
		const outcome = page.locator(".prompt-outcome");
		await proveInSheet(page);
		await expect(outcome).toContainText("Answered: OAuth");
		await change(request, { action: "answered-locally", id: plan });
		await page.getByRole("button", { name: "Next request" }).click();
		await expect(page).toHaveURL(
			`${localhostBase()}/#/approval/${encodeURIComponent(permission)}`,
		);
	});

	test("question Other + 409 race, plan feedback, omp dialog, and Codex plan/question flows", async ({
		errors,
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await setupPlatformPasskey(page, request, context);
		const { requestId } = await mockRealtime<{ requestId: string }>(request, {
			action: "interaction",
			id,
			kind: "question",
		});
		const card = await open(page, id);
		await card.getByRole("radio", { name: /OAuth/ }).check();
		await card.getByRole("checkbox", { name: /staging/ }).check();
		await card.getByRole("checkbox", { name: "Other" }).check();
		await card
			.getByLabel("Other answer: Which environments get it first?")
			.fill("canary");
		await card
			.getByRole("button", {
				name: /^Send answer( · (?:Face ID|Touch ID|passkey))?$/,
			})
			.click();
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Answered: OAuth · staging, canary by You/,
		);
		const late = await request.post(
			`/api/v1/approvals/${encodeURIComponent(requestId!)}/options`,
			{
				headers: H,
				data: {
					decision: "answer",
					answer: {
						kind: "question",
						answers: {
							"Which auth method should the API use?": ["API keys"],
							"Which environments get it first?": ["dev"],
						},
					},
				},
			},
		);
		expect(late.status()).toBe(409);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "plan" });
		const planCard = await open(page, id);
		const feedback = planCard.getByLabel("Feedback for the agent");
		// A live update can replace the card and close the form again.
		await expect(async () => {
			if (!(await feedback.isVisible()))
				await planCard
					.getByRole("button", { name: "Keep planning…" })
					.click({ timeout: 2_000 });
			await feedback.fill("Add a load test", { timeout: 2_000 });
		}).toPass({ timeout: 15_000 });
		await planCard.getByRole("button", { name: "Keep planning" }).click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			/^Keep planning by You /,
		);

		const omp = await agentId(request, "name=omp@apparish");
		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id: omp, kind: "select" });
		await (await open(page, omp))
			.getByRole("button", { name: /^staging/ })
			.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Picked: staging by You",
		);

		const codex = await agentId(request, "name=codex@apparish");
		await change(request, { action: "restore" });
		await change(request, {
			action: "interaction",
			id: codex,
			kind: "codex-live",
		});
		let codexCard = await open(page, codex);
		await codexCard.getByRole("radio", { name: /staging/ }).check();
		await codexCard
			.getByRole("button", {
				name: /^Send answer( · (?:Face ID|Touch ID|passkey))?$/,
			})
			.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Answered: staging by You/,
		);

		await change(request, { action: "restore" });
		await change(request, { action: "status", id: codex, status: "idle" });
		await change(request, {
			action: "codex-plan-proposal",
			id: codex,
			planId: "latest-plan",
			text: "## Implement the parser",
		});
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(codex)}`);
		const action = page.getByRole("button", {
			name: "Implement in this thread",
		});
		await expect(action).toBeVisible();
		const { requestId: rId } = await change(request, {
			action: "interaction",
			id: codex,
			kind: "codex-plan-with-clear-context",
		});
		await expect(action).toHaveCount(0);
		codexCard = await open(page, codex);
		await codexCard
			.getByRole("button", {
				name: "Yes, clear context and implement",
				exact: true,
			})
			.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Yes, clear context and implement by You",
		);
		expect(
			await apiGet<Approval>(request, `/api/v1/approvals/${rId}`),
		).toMatchObject({
			state: "allowed",
			answer: { kind: "plan", choice: "clear-context" },
		});

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id: codex, kind: "codex" });
		codexCard = await open(page, codex);
		await expect(codexCard).toContainText(
			"Waiting for an answer in the terminal on",
		);
		await expect(
			codexCard.getByRole("button", {
				name: /^Send answer( · (?:Face ID|Touch ID|passkey))?$/,
			}),
		).toHaveCount(0);
		const opened = page.waitForRequest(
			(r) => r.method() === "POST" && r.url().endsWith("/terminals"),
		);
		await codexCard.getByRole("button", { name: "Answer in terminal" }).click();
		expect((await opened).postDataJSON()).toMatchObject({
			mode: "attach",
			expectedPid: 12345,
		});
		const drawer = codexCard.getByRole("region", {
			name: "Integrated terminal",
		});
		await expect(drawer).toContainText("terminal ready (attach)");
		await expect(drawer.getByRole("button", { name: "Shell" })).toHaveCount(0);
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let sends = 0;
		await page.route("**/terminals/*/input", async (route) => {
			sends++;
			await held;
			await route.fulfill({ status: 409, json: { error: "gone" } });
		});
		const input = page.waitForRequest(
			(r) => r.method() === "POST" && r.url().endsWith("/input"),
		);
		await drawer.getByRole("button", { name: "ArrowDown" }).click();
		expect((await input).postDataJSON()).toMatchObject({ data: "\x1b[B" });
		await drawer.getByRole("button", { name: "Enter" }).click();
		release();
		await expect(drawer.getByRole("alert")).toContainText("unconfirmed input");
		await expect(drawer.getByRole("button", { name: "Enter" })).toBeDisabled();
		expect(sends).toBe(1);
		allow409(errors);
		await drawer.getByRole("button", { name: "Close terminal" }).click();
		await expect(drawer).toHaveCount(0);
	});

	test("the note about the other machine goes away when you answer again", async ({
		page,
		request,
		context,
	}) => {
		await resetPasskeys(request);
		await page.goto(localhostBase());
		await addAuthenticator(page, context);
		await page.goto("about:blank");
		const { id } = await change(request, {
			action: "add-agent",
			name: "Other machine fixture",
			harness: "opencode",
		});
		await change(request, { action: "needs-you", id });
		const local = (
			await apiGet<AttentionList>(request, "/api/v1/attention")
		).items.find((i) => i.approval?.agentId === id)!.approval!.requestId;
		await page.route("**/api/v1/**", async (route) => {
			const url = route.request().url();
			// The live stream would bring the prompt back as one of this machine.
			if (/\/events/.test(url)) return;
			if (/\/approvals\//.test(url)) return route.continue();
			const res = await route.fetch();
			const body = await res.text();
			return route.fulfill({
				response: res,
				body: body.replaceAll(`"${local}"`, `"laptop/${local}"`),
			});
		});
		let asked = 0;
		await page.route("**/approvals/*/options", (route) => {
			if (++asked === 1) return route.fulfill({ json: { needsProof: true } });
		});
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id!)}`);
		const card = page.locator(".prompt-inline .approval-card");
		const allow = card.getByRole("button", { name: /allow once/i });
		await expect(allow).toBeVisible();
		await allow.click();
		const note = card.getByText(/doesn't know this device yet/);
		await expect(note).toBeVisible();
		await allow.click();
		await expect.poll(() => asked).toBe(2);
		await expect(note).toHaveCount(0);
	});
});
