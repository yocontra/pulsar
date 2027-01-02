import type { Browser } from "@e2e-dev/web";
import type { APIRequest, Locator, Screen } from "e2e";
import type { Approval, AttentionList } from "../../src/http/wire.ts";
import {
	agentId,
	describe,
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
	restoreMock,
	setupPlatformPasskey,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

const change = mockRealtime;
async function open(
	browser: Browser,
	baseUrl: string,
	agent: string,
): Promise<Locator> {
	await browser.goto(
		`${localhostBase(baseUrl)}/#/approval/${encodeURIComponent(agent)}`,
	);
	const card = browser.locator(".prompt-inline .interaction-card");
	await expect(card).toBeVisible({ timeout: 15_000 });
	return card;
}
const addFixture = (r: APIRequest, name: string) =>
	change<{ id: string }>(r, {
		action: "add-agent",
		name,
		harness: "claude",
	}).then((x) => x.id);

describe("interactions", { tags: ["phone", "ios"] }, () => {
	test.afterEach(async ({ browser, request }) => {
		try {
			await browser.goto("about:blank");
		} finally {
			await change(request, { action: "restore" });
		}
	});

	test("server approval waits before provider confirms and Needs You groups requests", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const local = localhostBase(app.baseUrl);
		await resetPasskeys(request);
		await softAuthenticator(browser);
		await browser.goto(local);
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
			| { json: unknown; headers: Record<string, string> }
			| undefined;
		await browser.route(`**${path}`, async (route) => {
			decision = {
				json: JSON.parse(route.request.postData ?? "{}"),
				headers: { ...route.request.headers },
			};
			await route.fulfill({
				json: {
					won: true,
					approval: {
						...approval,
						state: "awaiting-provider",
						outcome: "Answer submitted. Waiting for provider confirmation.",
					},
				} as never,
			});
		});
		await browser.goto(`${local}/#/approval/${encodeURIComponent(id!)}`);
		await browser
			.locator(".prompt-inline .approval-card")
			.getByRole("button", { name: /allow once/i })
			.click();
		await proveInSheet(screen);
		const outcome = browser.locator(".prompt-outcome");
		await expect(outcome).toContainText("Waiting for provider confirmation.");
		const res = await request.post(`${local}${path}`, {
			json: decision!.json,
			headers: decision!.headers,
		});
		expect(res).toBeOK();
		await expect(outcome).toContainText(/Allowed once by/);
	});

	test("Needs You groups requests and cross-agent flow", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const local = localhostBase(app.baseUrl);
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
		await setupPlatformPasskey(browser, request, app.baseUrl);
		await browser.goto(`${local}/#/needs`);
		const needs = browser
			.locator(".needs-list")
			.or(screen.getByTestId("needs"));
		for (const name of ["Permissions", "Plans", "Questions"])
			await expect(
				needs
					.getByRole("heading", { name })
					.or(needs.getByRole("region", { name })),
			).toBeVisible();
		await needs
			.getByRole("button", {
				name: /^Answer, .*Reported parent|^Reported parent, Answer, /,
			})
			.click();
		const card = browser.locator(".prompt-inline .interaction-card");
		await card.getByRole("radio", { name: /OAuth/ }).check();
		await card.getByRole("checkbox", { name: /staging/ }).check();
		await card.getByRole("button", { name: /^Send answer/ }).click();
		const outcome = browser.locator(".prompt-outcome");
		await proveInSheet(screen);
		await expect(outcome).toContainText("Answered: OAuth");
		await change(request, { action: "answered-locally", id: plan });
		await screen.getByRole("button", { name: "Next request" }).click();
		await expect(browser).toHaveURL(
			`${local}/#/approval/${encodeURIComponent(permission)}`,
		);
	});

	test("question Other + 409 race, plan feedback, omp dialog, and Codex plan/question flows", async ({
		errors,
		browser,
		screen,
		request,
		app,
	}) => {
		const local = localhostBase(app.baseUrl);
		const id = await agentId(request, "name=apparish-auth");
		await setupPlatformPasskey(browser, request, app.baseUrl);
		const { requestId } = await mockRealtime<{ requestId: string }>(request, {
			action: "interaction",
			id,
			kind: "question",
		});
		const card = await open(browser, app.baseUrl, id);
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
		await proveInSheet(screen);
		await expect(browser.locator(".prompt-outcome")).toContainText(
			/Answered: OAuth · staging, canary by You/,
		);
		const late = await request.post(
			`/api/v1/approvals/${encodeURIComponent(requestId!)}/options`,
			{
				headers: H,
				json: {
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
		expect(late.status).toBe(409);

		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id, kind: "plan" });
		const planCard = await open(browser, app.baseUrl, id);
		const feedback = planCard.getByLabel("Feedback for the agent");
		await expect(async () => {
			if (!(await feedback.isVisible()))
				await planCard
					.getByRole("button", { name: "Keep planning…" })
					.click({ timeout: 2_000 });
			await feedback.fill("Add a load test", { timeout: 2_000 });
		}).toPass({ timeout: 15_000 });
		await planCard.getByRole("button", { name: "Keep planning" }).click();
		await expect(browser.locator(".prompt-outcome")).toContainText(
			/^Keep planning by You /,
		);

		const omp = await agentId(request, "name=omp@apparish");
		await change(request, { action: "restore" });
		await change(request, { action: "interaction", id: omp, kind: "select" });
		await (await open(browser, app.baseUrl, omp))
			.getByRole("button", { name: /^staging/ })
			.click();
		await expect(browser.locator(".prompt-outcome")).toContainText(
			"Picked: staging by You",
		);

		const codex = await agentId(request, "name=codex@apparish");
		await change(request, { action: "restore" });
		await change(request, {
			action: "interaction",
			id: codex,
			kind: "codex-live",
		});
		let codexCard = await open(browser, app.baseUrl, codex);
		await codexCard.getByRole("radio", { name: /staging/ }).check();
		await codexCard
			.getByRole("button", {
				name: /^Send answer( · (?:Face ID|Touch ID|passkey))?$/,
			})
			.click();
		await expect(browser.locator(".prompt-outcome")).toContainText(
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
		await browser.goto(`${local}/#/a/${encodeURIComponent(codex)}`);
		const action = screen.getByRole("button", {
			name: "Implement in this thread",
		});
		await expect(action).toBeVisible();
		const { requestId: rId } = await change(request, {
			action: "interaction",
			id: codex,
			kind: "codex-plan-with-clear-context",
		});
		await expect(action).toHaveCount(0);
		codexCard = await open(browser, app.baseUrl, codex);
		await codexCard
			.getByRole("button", { name: "Yes, clear context and implement" })
			.click();
		await expect(browser.locator(".prompt-outcome")).toContainText(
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
		codexCard = await open(browser, app.baseUrl, codex);
		await expect(codexCard).toContainText(
			"Waiting for an answer in the terminal on",
		);
		await expect(
			codexCard.getByRole("button", {
				name: /^Send answer( · (?:Face ID|Touch ID|passkey))?$/,
			}),
		).toHaveCount(0);
		const opened = browser.waitForRequest(
			(r) => r.method === "POST" && r.url.endsWith("/terminals"),
		);
		await codexCard.getByRole("button", { name: "Answer in terminal" }).click();
		expect(JSON.parse((await opened).postData ?? "{}")).toMatchObject({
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
		await browser.route("**/terminals/*/input", async (route) => {
			sends++;
			await held;
			await route.fulfill({ status: 409, json: { error: "gone" } });
		});
		const input = browser.waitForRequest(
			(r) => r.method === "POST" && r.url.endsWith("/input"),
		);
		await drawer.getByRole("button", { name: "ArrowDown" }).click();
		expect(JSON.parse((await input).postData ?? "{}")).toMatchObject({
			data: "\x1b[B",
		});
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
		browser,
		request,
		app,
	}) => {
		const local = localhostBase(app.baseUrl);
		await resetPasskeys(request);
		await browser.goto(local);
		await softAuthenticator(browser);
		await browser.goto("about:blank");
		const { id } = await change(request, {
			action: "add-agent",
			name: "Other machine fixture",
			harness: "opencode",
		});
		await change(request, { action: "needs-you", id });
		const reqId = (
			await apiGet<AttentionList>(request, "/api/v1/attention")
		).items.find((i) => i.approval?.agentId === id)!.approval!.requestId;
		const eventsHold = Promise.withResolvers<void>();
		await browser.route("**/api/v1/**", async (route) => {
			const url = route.request.url;
			if (/\/events/.test(url)) {
				await eventsHold.promise;
				return route.abort().catch(() => {});
			}
			if (/\/approvals\//.test(url)) return route.continue();
			const res = await route.fetch();
			const body = await res.text();
			return route.fulfill({
				status: res.status,
				headers: res.headers,
				body: body.replaceAll(`"${reqId}"`, `"laptop/${reqId}"`),
			});
		});
		let asked = 0;
		await browser.route("**/approvals/*/options", (route) => {
			if (++asked === 1) return route.fulfill({ json: { needsProof: true } });
			return route.continue();
		});
		try {
			await browser.goto(`${local}/#/approval/${encodeURIComponent(id!)}`);
			const card = browser.locator(".prompt-inline .approval-card");
			const allow = card.getByRole("button", { name: /allow once/i });
			await expect(allow).toBeVisible();
			await allow.click();
			const note = card.getByText(/doesn't know this device yet/);
			await expect(note).toBeVisible();
			await allow.click();
			await expect.poll(() => asked).toBe(2);
			await expect(note).toHaveCount(0);
		} finally {
			eventsHold.resolve();
		}
	});
});

test("a long conversation does not squash its title", {
	tags: ["phone"],
}, async ({ browser, request }) => {
	const id = await agentId(request, "name=chat-blocks");
	await mockRealtime(request, {
		action: "session-title",
		id,
		title: "Nightly release investigation",
	});
	await browser.goto(`/#/a/${encodeURIComponent(id)}`);
	const title = browser.locator(".session-conversation-title").last();
	await expect(title).toBeVisible();
	expect(
		await browser.evaluate<boolean>(() => {
			const el = [
				...document.querySelectorAll(".session-conversation-title"),
			].at(-1)!;
			return el.clientHeight >= el.scrollHeight && el.clientHeight > 20;
		}),
	).toBe(true);
	await restoreMock(request);
});
