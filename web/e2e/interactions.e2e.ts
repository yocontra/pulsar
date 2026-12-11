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
import { apiGet, H, mockRealtime, setupPasskey } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

const change = mockRealtime;
async function open(page: Page, agent: string): Promise<Locator> {
	await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(agent)}`);
	const card = page.locator(".prompt-inline .interaction-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}
const addFixture = (request: APIRequestContext, name: string) =>
	change<{ id: string }>(request, {
		action: "add-agent",
		name,
		harness: "claude",
	}).then((r) => r.id);

test.describe("interactions", () => {
	test.afterEach(async ({ page, request }) => {
		try {
			if (!page.isClosed()) await page.goto("about:blank");
		} finally {
			await change(request, { action: "restore" });
		}
	});

	test("server approval waits before provider confirms and Needs You groups requests", async ({
		browserName,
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
		if (browserName === "webkit") {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else await setupPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/needs`);
		const needs = page.locator(".needs-list").or(page.getByTestId("needs"));
		for (const name of ["Permissions", "Plans", "Questions"])
			await expect(
				needs
					.getByRole("heading", { name, exact: true })
					.or(needs.getByRole("region", { name, exact: true })),
			).toBeVisible();
		await needs
			.getByRole("button", { name: /^Answer, .*Reported parent/ })
			.click();
		const card = page.locator(".prompt-inline .interaction-card");
		await card.getByRole("radio", { name: /OAuth/ }).check();
		await card.getByRole("checkbox", { name: /staging/ }).check();
		await card.getByRole("button", { name: /^Send answer/ }).click();
		await proveInSheet(page);
		await expect(outcome).toContainText("Answered: OAuth");
		await change(request, { action: "answered-locally", id: plan });
		await page.getByRole("button", { name: "Next request" }).click();
		await expect(page).toHaveURL(
			`${localhostBase()}/#/approval/${encodeURIComponent(permission)}`,
		);
	});

	test("question Other + 409 race, plan feedback, omp host dialogs, and Codex plan/question flows", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await setupPasskey(page, request, context);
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
			.getByRole("button", { name: /^Send answer( · Face ID)?$/ })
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
		await planCard.getByRole("button", { name: "Keep planning…" }).click();
		await planCard.getByLabel("Feedback for the agent").fill("Add a load test");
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
		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id: omp, kind: "input" });
		const inCard = await open(page, omp);
		await inCard.getByLabel("Commit message").fill("fix: serialize refresh");
		await inCard.getByRole("button", { name: /^Send( · Face ID)?$/ }).click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered by You",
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
			.getByRole("button", { name: /^Send answer( · Face ID)?$/ })
			.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Answered: staging by You/,
		);

		for (const [choice, label, state] of [
			["clear-context", "Yes, clear context and implement", "allowed"],
			["revise", "No, stay in Plan mode", "denied"],
		] as const) {
			await change(request, { action: "restore" });
			const { requestId: rId } = await change(request, {
				action: "interaction",
				id: codex,
				kind:
					choice === "clear-context"
						? "codex-plan-with-clear-context"
						: "codex-plan",
			});
			codexCard = await open(page, codex);
			await codexCard.getByRole("button", { name: label, exact: true }).click();
			await expect(page.locator(".prompt-outcome")).toContainText(
				`${label} by You`,
			);
			expect(
				await apiGet<Approval>(request, `/api/v1/approvals/${rId}`),
			).toMatchObject({ state, answer: { kind: "plan", choice } });
		}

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
		await change(request, {
			action: "interaction",
			id: codex,
			kind: "codex-plan",
		});
		await expect(
			page.getByRole("button", { name: "Yes, implement this plan" }),
		).toBeVisible();
		await expect(action).toHaveCount(0);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id: codex, kind: "codex" });
		codexCard = await open(page, codex);
		await expect(codexCard).toContainText(
			"Waiting for an answer in the terminal on",
		);
		await expect(
			codexCard.getByRole("button", { name: /^Send answer( · Face ID)?$/ }),
		).toBeDisabled();
	});
});
