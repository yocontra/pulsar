import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type {
	Approval,
	AttentionItem,
	AttentionList,
} from "../../src/http/wire.ts";
import {
	addAuthenticator,
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
	withPasskey,
} from "./fixtures.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

/**
 * Interactions answered from the app, on the
 * desktop (dialog) and the phone (sheet): every kind, the passkey gate,
 * and first answer wins against the agent's own screen and another device.
 * Runs in the `interactions-desktop` and `interactions-phone` projects.
 */

async function change(request: APIRequestContext, body: object) {
	const res = await request.post("/api/v1/__mock/realtime", {
		headers: { "X-Pulsar": "1" },
		data: body,
	});
	expect(res.ok()).toBe(true);
	return (await res.json()) as Record<string, string>;
}

/** Opens the agent's interaction card, inline in its conversation. */
async function open(page: Page, agent: string): Promise<Locator> {
	await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(agent)}`);
	const card = page.locator(".prompt-inline .interaction-card");
	// The card waits on the attention list and two lazy chunks: slow machines.
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}

/** The answer's options request, made again (another device answering late). */
async function lateOptions(
	request: APIRequestContext,
	requestId: string,
	answer: object,
) {
	const r = await request.post(
		`/api/v1/approvals/${encodeURIComponent(requestId)}/options`,
		{
			headers: { "X-Pulsar": "1" },
			data: { decision: "answer", answer },
		},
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

	test("a server approval shows waiting before the provider confirms", async ({
		page,
		request,
		context,
	}) => {
		const { id } = await change(request, {
			action: "add-agent",
			name: "Provider approval fixture",
			harness: "opencode",
		});
		if (!id) throw new Error("Mock server did not create the approval fixture");
		await page.goto(localhostBase());
		await withPasskey(page, request, context);
		await change(request, { action: "needs-you", id });
		const response = await request.get("/api/v1/attention", {
			headers: { "X-Pulsar": "1" },
		});
		const approval = ((await response.json()) as AttentionList).items.find(
			(item) => item.approval?.agentId === id,
		)!.approval!;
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
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id)}`);
		const card = page.locator(".prompt-inline .approval-card");
		await expect(card).toBeVisible({ timeout: 15_000 });
		await card.getByRole("button", { name: /allow once/i }).click();
		await proveInSheet(page);
		const outcome = page.locator(".prompt-outcome");
		await expect(outcome).toContainText("Waiting for provider confirmation.");
		await expect(outcome.locator(".lucide-clock")).toBeVisible();
		expect(decision).toBeDefined();
		const confirmed = await request.post(
			`${localhostBase()}${path}`,
			decision!,
		);
		expect(confirmed.ok()).toBe(true);
		await expect(outcome).toContainText(/Allowed once by/);
		await expect(outcome.locator(".lucide-circle-check")).toBeVisible();
	});

	test("Needs You groups typed requests and checks the next request after answering", async ({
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
		const first = await request.get("/api/v1/attention", {
			headers: { "X-Pulsar": "1" },
		});
		const oldPlan = ((await first.json()) as AttentionList).items.find(
			(item) => item.approval?.agentId === plan,
		);
		let planAnswered = false;
		await page.route("**/api/v1/attention", async (route) => {
			const response = await route.fetch();
			const data = (await response.json()) as AttentionList;
			const items: AttentionItem[] = data.items;
			if (planAnswered && oldPlan?.approval)
				items.unshift({
					...oldPlan,
					approval: { ...oldPlan.approval, state: "allowed" },
				});
			await route.fulfill({ response, json: { items, total: items.length } });
		});
		if (browserName === "webkit") {
			await resetPasskeys(request);
			await softAuthenticator(page);
		} else {
			await page.goto(localhostBase());
			await withPasskey(page, request, context);
		}
		await page.goto(`${localhostBase()}/#/needs`);
		const needs = page.locator(".needs-list").or(page.getByTestId("needs"));
		for (const name of ["Permissions", "Plans", "Questions"]) {
			await expect(
				needs
					.getByRole("heading", { name, exact: true })
					.or(needs.getByRole("region", { name, exact: true })),
			).toBeVisible();
		}
		await expect(
			needs.getByRole("button", { name: /^Review permission/ }).first(),
		).toBeVisible();
		await expect(
			needs.getByRole("button", { name: /^Review plan/ }),
		).toBeVisible();
		await needs
			.getByRole("button", { name: /^Answer, .*Reported parent/ })
			.click();
		await expect(page).toHaveURL(
			`${localhostBase()}/#/approval/${encodeURIComponent(question)}`,
		);
		const card = page.locator(".prompt-inline .interaction-card");
		await card.getByRole("radio", { name: /OAuth/ }).check();
		await card.getByRole("checkbox", { name: /staging/ }).check();
		await card.getByRole("button", { name: /^Send answer/ }).click();
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered: OAuth",
		);
		planAnswered = true;
		await change(request, { action: "answered-locally", id: plan });
		const current = page.waitForRequest((r) =>
			r.url().endsWith("/api/v1/attention"),
		);
		await page.getByRole("button", { name: "Next request" }).click();
		expect((await current).method()).toBe("GET");
		await expect(page).toHaveURL(
			`${localhostBase()}/#/approval/${encodeURIComponent(permission!)}`,
		);
		await expect(
			page.getByRole("button", { name: /^Allow once/i }),
		).toBeVisible();
	});

	test("a question: chips, options, Other; signed answer; a later answer loses", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(localhostBase());
		await withPasskey(page, request, context);
		const { requestId } = await change(request, {
			action: "interaction",
			id,
			kind: "question",
		});
		const card = await open(page, id);
		await expect(
			card
				.getByRole("heading", { name: "Claude asks" })
				.or(card.getByText("Claude asks").first()),
		).toBeVisible();
		await expect(
			card.locator(".ix-chip", { hasText: "Auth method" }),
		).toBeVisible();
		await expect(card).toContainText("Sign in with the identity provider");
		const send = card.getByRole("button", {
			name: /^Send answer( · Face ID)?$/,
		});
		await expect(send).toBeDisabled();
		await card.getByRole("radio", { name: /OAuth/ }).check();
		await card.getByRole("checkbox", { name: /staging/ }).check();
		await card.getByRole("checkbox", { name: "Other" }).check();
		await card
			.getByLabel("Other answer: Which environments get it first?")
			.fill("canary");
		await send.click();
		// Not proven in this tab yet: one check, then the answer goes with the session.
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Answered: OAuth · staging, canary by You · passkey session on /,
		);
		// Another device answering after: refused with the outcome.
		const late = await lateOptions(request, requestId!, {
			kind: "question",
			answers: {
				"Which auth method should the API use?": ["API keys"],
				"Which environments get it first?": ["dev"],
			},
		});
		expect(late.status).toBe(409);
		expect(JSON.stringify(late.body)).toContain("Answered: OAuth");
	});

	test("a plan: Markdown, then Keep planning with feedback", async ({
		page,
		request,
		context,
	}) => {
		await page.addInitScript(() => {
			Object.assign(window, { __pulsarE2E: {} });
		});
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(localhostBase());
		await withPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "plan" });
		const card = await open(page, id);
		await expect(card).toContainText("Claude's plan");
		await expect(
			card.locator(".ix-plan-body h2", {
				hasText: "Fix the token refresh race",
			}),
		).toBeVisible();
		await expect(card.locator(".ix-plan-body li")).toHaveCount(3);
		await card.getByRole("button", { name: "Keep planning…" }).click();
		await card.getByLabel("Feedback for the agent").fill("Add a load test");
		if (await page.locator("html[data-platform=phone]").count()) {
			await page.evaluate(async () => {
				const hooks = (
					window as unknown as {
						__pulsarE2E: {
							toast: (message: string, options: object) => Promise<unknown>;
						};
					}
				).__pulsarE2E;
				await hooks.toast("Fixture notification", { duration: 60000 });
			});
			const notice = page.getByText("Fixture notification");
			await expect(notice).toBeVisible();
			await expect(notice.locator("xpath=ancestor::ol")).toHaveAttribute(
				"data-y-position",
				"top",
			);
		}
		await card.getByRole("button", { name: "Keep planning" }).click();
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			/^Keep planning by You /,
		);
	});

	test("host dialogs: select, confirm and input from omp", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=omp@apparish");
		await page.goto(localhostBase());
		await withPasskey(page, request, context);

		await change(request, { action: "interaction", id, kind: "select" });
		let card = await open(page, id);
		await expect(card).toContainText("Deploy where?");
		await card.getByRole("button", { name: /^staging/ }).click();
		// Proven once here: the confirm and the input below ask nothing more.
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Picked: staging by You",
		);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "confirm" });
		card = await open(page, id);
		await expect(card).toContainText("This rewrites 3 commits on origin.");
		await card.getByRole("button", { name: /^Yes( · Face ID)?$/ }).click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Confirmed by You",
		);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "input" });
		card = await open(page, id);
		await card.getByLabel("Commit message").fill("fix: serialize refresh");
		await card.getByRole("button", { name: /^Send( · Face ID)?$/ }).click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered by You",
		);
	});

	test("the agent's own screen answers first: the card shows it", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		await page.goto(localhostBase());
		await withPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "question" });
		const card = await open(page, id);
		await expect(card.getByRole("radio", { name: /OAuth/ })).toBeVisible();
		await change(request, { action: "answered-locally", id });
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Answered on studio",
		);
		await expect(card.getByRole("radio", { name: /OAuth/ })).toHaveCount(0);
	});

	test("Codex in its app-server: answered from the app", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await page.goto(localhostBase());
		await withPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "codex-live" });
		const card = await open(page, id);
		await expect(card).toContainText("Codex asks");
		await expect(card).not.toContainText(
			"Waiting for an answer in the terminal",
		);
		await card.getByRole("radio", { name: /staging/ }).check();
		await card
			.getByRole("button", { name: /^Send answer( · Face ID)?$/ })
			.click();
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText(
			/Answered: staging by You/,
		);
	});

	for (const [choice, label, state] of [
		["approve", "Yes, implement this plan", "allowed"],
		["clear-context", "Yes, clear context and implement", "allowed"],
		["revise", "No, stay in Plan mode", "denied"],
	] as const) {
		test(`Codex plan review: ${label}`, async ({ page, request, context }) => {
			const id = await agentId(request, "name=codex@apparish");
			await page.goto(localhostBase());
			await withPasskey(page, request, context);
			const { requestId } = await change(request, {
				action: "interaction",
				id,
				kind:
					choice === "clear-context"
						? "codex-plan-with-clear-context"
						: "codex-plan",
			});
			const card = await open(page, id);
			await expect(card).toHaveAccessibleName(/^Codex's plan:/);
			await expect(
				card.getByRole("heading", { name: "Fix the token refresh race" }),
			).toBeVisible();
			if (choice !== "clear-context") {
				await expect(
					card.getByRole("button", {
						name: "Yes, clear context and implement",
					}),
				).toHaveCount(0);
			}
			await card.getByRole("button", { name: label, exact: true }).click();
			await proveInSheet(page);
			const outcome = page.locator(".prompt-outcome");
			await expect(outcome).toContainText(`${label} by You`);
			if (state === "denied") await expect(outcome).toHaveClass(/\bno\b/);
			const response = await request.get(`/api/v1/approvals/${requestId}`, {
				headers: { "X-Pulsar": "1" },
			});
			expect(response.ok()).toBe(true);
			expect((await response.json()) as Approval).toMatchObject({
				state,
				answer: { kind: "plan", choice },
			});
		});
	}

	test("a Codex proposal offers a separate, proved implementation action", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		const planId = "latest-plan";
		const text = "## Implement the parser\n\nAdd coverage for empty input.";
		await change(request, { action: "status", id, status: "idle" });
		await change(request, { action: "transcript", id, text });
		await change(request, { action: "codex-plan-proposal", id, planId, text });
		await page.goto(localhostBase());
		await withPasskey(page, request, context);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		const proposal = page.getByRole("region", { name: "Codex plan proposal" });
		const action = proposal.getByRole("button", {
			name: "Implement in this thread",
		});
		await expect(action).toBeVisible();
		await expect(
			proposal
				.locator("xpath=ancestor::*[contains(@class, 'ds-prose')][1]")
				.getByRole("heading", { name: "Implement the parser" }),
		).toBeVisible();
		await expect(proposal).toContainText(
			"The terminal plan picker may stay open.",
		);
		const response = await request.get("/api/v1/attention", {
			headers: { "X-Pulsar": "1" },
		});
		expect(
			((await response.json()) as AttentionList).items.some(
				(item) => item.agent.id === id,
			),
		).toBe(false);
		const submit = page.waitForResponse((response) =>
			response.url().endsWith("/controls/plan"),
		);
		await action.click();
		await proveInSheet(page);
		const result = await submit;
		expect(result.request().postDataJSON()).toEqual({ planId });
		expect(await result.json()).toMatchObject({ result: "ok" });
		await expect(
			page.getByText("Implementation requested", { exact: true }),
		).toBeVisible();
	});

	test("a native Codex review replaces the separate proposal action", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await change(request, { action: "status", id, status: "idle" });
		await change(request, {
			action: "codex-plan-proposal",
			id,
			planId: "latest-plan",
			text: "## Fix the token refresh race",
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
	});

	test("Codex with --no-daemon: shown read-only, answered only in its terminal", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await change(request, { action: "interaction", id, kind: "codex" });
		const card = await open(page, id);
		await expect(card).toContainText("Codex asks");
		await expect(card).toContainText(
			"Waiting for an answer in the terminal on",
		);
		await expect(card).toContainText("Which environment should I deploy to?");
		await expect(
			card.getByRole("button", { name: /^Send answer( · Face ID)?$/ }),
		).toBeDisabled();
		await change(request, { action: "answered-locally", id });
		await expect(page.locator(".prompt-outcome")).toContainText("Answered on");
	});

	test("no passkey: Prove Human first, then the answer goes on", async ({
		page,
		request,
		context,
	}) => {
		await resetPasskeys(request);
		await page.goto(localhostBase());
		await addAuthenticator(page, context);
		const id = await agentId(request, "name=omp@apparish");
		await change(request, { action: "interaction", id, kind: "confirm" });
		const card = await open(page, id);
		await card.getByRole("button", { name: /^Yes( · Face ID)?$/ }).click();
		// Nothing is answered before the person is proven.
		await expect(page.locator(".prompt-outcome")).toHaveCount(0);
		await proveInSheet(page);
		await expect(page.locator(".prompt-outcome")).toContainText("Confirmed by");
	});
});
