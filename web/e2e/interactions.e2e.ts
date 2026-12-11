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

async function lateOptions(
	request: APIRequestContext,
	requestId: string,
	answer: object,
) {
	const r = await request.post(
		`/api/v1/approvals/${encodeURIComponent(requestId)}/options`,
		{ headers: H, data: { decision: "answer", answer } },
	);
	return { status: r.status(), body: await r.json() };
}

test.describe("interactions", () => {
	test.afterEach(async ({ page, request }) => {
		try {
			if (!page.isClosed()) await page.goto("about:blank");
		} finally {
			await change(request, { action: "restore" });
		}
	});

	test("server approval shows waiting before provider confirms and handles un-passed proof", async ({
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
		const { items } = await apiGet<AttentionList>(request, "/api/v1/attention");
		const approval = items.find((i) => i.approval?.agentId === id)!.approval!;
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
		const card = page.locator(".prompt-inline .approval-card");
		await card.getByRole("button", { name: /allow once/i }).click();
		await proveInSheet(page);
		const outcome = page.locator(".prompt-outcome");
		await expect(outcome).toContainText("Waiting for provider confirmation.");
		const confirmed = await request.post(
			`${localhostBase()}${path}`,
			decision!,
		);
		expect(confirmed.ok()).toBe(true);
		await expect(outcome).toContainText(/Allowed once by/);
	});

	test("Needs You groups typed requests and Next request checks attention list", async ({
		browserName,
		page,
		request,
		context,
	}) => {
		const question = await agentId(request, "name=apparish-auth");
		const { id: permission } = await change(request, {
			action: "add-agent",
			name: "Permission fixture",
			harness: "claude",
		});
		const { id: plan } = await change(request, {
			action: "add-agent",
			name: "Plan fixture",
			harness: "claude",
		});
		const { id: parent } = await change(request, {
			action: "add-agent",
			name: "Reported parent",
			harness: "claude",
		});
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
		} else {
			await setupPasskey(page, request, context);
		}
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
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered: OAuth",
		);
		await change(request, { action: "answered-locally", id: plan });
		await page.getByRole("button", { name: "Next request" }).click();
		await expect(page).toHaveURL(
			`${localhostBase()}/#/approval/${encodeURIComponent(permission!)}`,
		);
	});

	test("question with Other + 409 race, and plan Keep planning feedback", async ({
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
		const late = await lateOptions(request, requestId!, {
			kind: "question",
			answers: {
				"Which auth method should the API use?": ["API keys"],
				"Which environments get it first?": ["dev"],
			},
		});
		expect(late.status).toBe(409);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "plan" });
		const planCard = await open(page, id);
		await expect(planCard.locator(".ix-plan-body li")).toHaveCount(3);
		await planCard.getByRole("button", { name: "Keep planning…" }).click();
		await planCard.getByLabel("Feedback for the agent").fill("Add a load test");
		await planCard.getByRole("button", { name: "Keep planning" }).click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			/^Keep planning by You /,
		);
	});

	test("omp host dialogs and terminal-answered state", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=omp@apparish");
		await setupPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "select" });
		let card = await open(page, id);
		await card.getByRole("button", { name: /^staging/ }).click();
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Picked: staging by You",
		);
		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "input" });
		card = await open(page, id);
		await card.getByLabel("Commit message").fill("fix: serialize refresh");
		await card.getByRole("button", { name: /^Send( · Face ID)?$/ }).click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered by You",
		);

		const auth = await agentId(request, "name=apparish-auth");
		await change(request, {
			action: "interaction",
			id: auth,
			kind: "question",
		});
		const qCard = await open(page, auth);
		await expect(qCard.getByRole("radio", { name: /OAuth/ })).toBeVisible();
		await change(request, { action: "answered-locally", id: auth });
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered on studio",
		);
	});

	test("Codex app-server live question, plan review, proposal replacement, and --no-daemon", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await setupPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "codex-live" });
		let card = await open(page, id);
		await card.getByRole("radio", { name: /staging/ }).check();
		await card
			.getByRole("button", { name: /^Send answer( · Face ID)?$/ })
			.click();
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Answered: staging by You/,
		);

		for (const [choice, label, state] of [
			["clear-context", "Yes, clear context and implement", "allowed"],
			["revise", "No, stay in Plan mode", "denied"],
		] as const) {
			await change(request, { action: "restore" });
			const { requestId } = await change(request, {
				action: "interaction",
				id,
				kind:
					choice === "clear-context"
						? "codex-plan-with-clear-context"
						: "codex-plan",
			});
			card = await open(page, id);
			await card.getByRole("button", { name: label, exact: true }).click();
			await expect(page.locator(".prompt-outcome")).toContainText(
				`${label} by You`,
			);
			expect(
				await apiGet<Approval>(request, `/api/v1/approvals/${requestId}`),
			).toMatchObject({ state, answer: { kind: "plan", choice } });
		}

		await change(request, { action: "restore" });
		await change(request, { action: "status", id, status: "idle" });
		await change(request, {
			action: "codex-plan-proposal",
			id,
			planId: "latest-plan",
			text: "## Implement the parser",
		});
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		const action = page.getByRole("button", {
			name: "Implement in this thread",
		});
		await expect(action).toBeVisible();
		await change(request, { action: "interaction", id, kind: "codex-plan" });
		await expect(
			page.getByRole("button", { name: "Yes, implement this plan" }),
		).toBeVisible();
		await expect(action).toHaveCount(0);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "codex" });
		card = await open(page, id);
		await expect(card).toContainText(
			"Waiting for an answer in the terminal on",
		);
		await expect(
			card.getByRole("button", { name: /^Send answer( · Face ID)?$/ }),
		).toBeDisabled();
	});
});
