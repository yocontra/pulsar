import type { APIRequestContext, Page } from "@playwright/test";
import type { AgentsPage } from "../src/api/types.ts";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	test,
} from "./fixtures.ts";
import { apiGet, mockPost, mockRealtime, setupPasskey } from "./helpers.ts";

interface Rule {
	method?: string;
	path: string;
	count?: number;
	beforeMs?: number;
	afterMs?: number;
	fail?: number;
	failAfter?: number;
	hold?: string;
}

const faults = (
	request: APIRequestContext,
	body: { rules?: Rule[]; echoMs?: number; echoHold?: string } = {},
) => mockPost(request, "faults", body);

const held = async (request: APIRequestContext, name: string) =>
	(
		await apiGet<{ waiting: number }>(
			request,
			`/api/v1/__mock/held?hold=${encodeURIComponent(name)}`,
		)
	).waiting;

const release = (request: APIRequestContext, name: string) =>
	mockPost(request, "release", { hold: name });

test.afterEach(async ({ request, errors }) => {
	await faults(request);
	const injected =
		/^Failed to load resource: the server responded with a status of 50[023]/;
	for (let i = errors.length - 1; i >= 0; i--)
		if (injected.test(errors[i]!)) errors.splice(i, 1);
});

async function openSession(page: Page, id: string) {
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(page.locator(".session-header h1")).toBeVisible();
	await expect(page.locator(".transcript-skel")).toHaveCount(0, {
		timeout: 15_000,
	});
}

const bubbles = (page: Page, text: string) =>
	page.locator(".ds-turn--user, .ds-turn--peer.is-app", { hasText: text });
const echoed = (page: Page, text: string) =>
	page.locator(".ds-turn[data-pulsar-id]:not([data-msg-id^='local:'])", {
		hasText: text,
	});

async function send(page: Page, text: string) {
	await page.locator(".composer-input").fill(text);
	await page.keyboard.press("ControlOrMeta+Enter");
}

test.describe("optimistic sends", () => {
	test("slow send shows optimistic bubble until echo replaces it", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		await faults(request, {
			rules: [{ method: "POST", path: "/send", hold: "send" }],
			echoHold: "echo",
		});
		const text = `slow send ${Date.now()}`;
		await send(page, text);
		await expect(bubbles(page, text)).toHaveCount(1);
		await expect(page.locator('[data-send-state="sending"]')).toBeVisible();
		await expect.poll(() => held(request, "send")).toBe(1);
		await expect(page.locator(".composer-input")).toHaveValue("");
		const other = await agentId(request, "name=apparish-auth");
		await page.evaluate((a) => {
			location.hash = `#/a/${encodeURIComponent(a)}`;
		}, other);
		await expect(bubbles(page, text)).toHaveCount(0);
		await page.evaluate((a) => {
			location.hash = `#/a/${encodeURIComponent(a)}`;
		}, id);
		await expect(bubbles(page, text)).toHaveCount(1);
		await release(request, "send");
		await expect(page.locator('[data-send-state="sending"]')).toHaveCount(0);
		await expect.poll(() => held(request, "echo")).toBe(1);
		await release(request, "echo");
		await expect(echoed(page, text)).toHaveCount(1);
		await expect(
			page.locator(".ds-turn[data-msg-id^='local:']", { hasText: text }),
		).toHaveCount(0);
		await expect(bubbles(page, text).locator(".ds-delivery")).toHaveText(
			/^(Sent|Delivered|Read|Replied)/,
		);
	});

	test("failed delivery receipt stays with its bubble and Delete removes failed send", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		const first = `first delivery ${Date.now()}`;
		const sent = page.waitForResponse(
			(r) =>
				new URL(r.url()).pathname === "/api/v1/send" &&
				r.request().method() === "POST",
		);
		await send(page, first);
		const {
			message: { id: messageId },
		} = await (await sent).json();
		await expect(echoed(page, first)).toHaveCount(1);
		await send(page, `second ${Date.now()}`);
		await mockRealtime(request, {
			action: "receipt",
			messageId,
			state: "failed",
		});
		await expect(
			echoed(page, first).getByRole("button", { name: "Retry" }),
		).toBeVisible();
		await page.reload();
		await expect(
			echoed(page, first).getByRole("button", { name: "Retry" }),
		).toBeVisible();

		await faults(request, {
			rules: [{ method: "POST", path: "/send", fail: 500, count: 1 }],
		});
		const deleted = `deleted ${Date.now()}`;
		await send(page, deleted);
		await page
			.locator('[data-send-state="failed"]')
			.getByRole("button", { name: "Delete" })
			.click();
		await expect(bubbles(page, deleted)).toHaveCount(0);
	});

	test("lost response Retry deduplicates via clientId and multi-agent send errors cleanly", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		await faults(request, {
			rules: [{ method: "POST", path: "/send", failAfter: 502, count: 1 }],
			echoMs: 1200,
		});
		const text = `lost response ${Date.now()}`;
		await send(page, text);
		const failed = page.locator('[data-send-state="failed"]');
		await expect(failed).toContainText("Not sent");
		await failed.getByRole("button", { name: "Retry" }).click();
		await page.waitForTimeout(2000);
		await expect(bubbles(page, text)).toHaveCount(1);
		await expect(page.locator(".ds-send-state")).toHaveCount(0);

		await page.goto("/");
		await page.locator('[data-node="m:studio/p:apparish"] .row-main').click();
		await faults(request, {
			rules: [
				{ method: "POST", path: "/send", beforeMs: 800, fail: 503, count: 1 },
			],
		});
		await page
			.locator(".scope .composer-input")
			.fill("several recipients, failing");
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(page.locator(".composer .error")).toBeVisible({
			timeout: 8000,
		});
		await expect(page.locator(".scope .composer-input")).toHaveValue(
			"several recipients, failing",
		);
	});
});

test("reconfirmed broadcast gets new client ID and retries idempotently", async ({
	page,
	errors,
}) => {
	const ids: string[] = [];
	await page.route("**/api/v1/send", async (route) => {
		const input = route.request().postDataJSON();
		if (input.dryRun) return route.continue();
		ids.push(input.clientId);
		if (ids.length === 1)
			return route.continue({
				postData: JSON.stringify({ ...input, resolveToken: "expired" }),
			});
		if (ids.length === 2)
			return route.fulfill({
				status: 503,
				json: {
					error: { code: "unreachable", message: "Temporarily unreachable" },
				},
			});
		return route.continue();
	});
	await page.goto("/#/broadcast?s=name%3Dapparish-auth");
	await page.getByLabel("Broadcast message").fill("Check revised audience");
	await page.locator(".bc-send-btn").click();
	const confirm = page.getByRole("alertdialog", { name: "Confirm send" });
	await expect(confirm).toContainText("confirmation expired");
	await confirm.getByRole("button", { name: "Confirm send to 1" }).click();
	await page
		.locator(".bc-error")
		.getByRole("button", { name: "Retry" })
		.click();
	await expect(
		page.getByRole("link", { name: "View recipients and follow up" }),
	).toBeVisible();
	expect(ids).toHaveLength(3);
	expect(ids[1]).not.toBe(ids[0]);
	expect(ids[2]).toBe(ids[1]);
	const idx = errors.findIndex((line) =>
		/^Failed to load resource: the server responded with a status of 409/.test(
			line,
		),
	);
	if (idx >= 0) errors.splice(idx, 1);
});

test("answers show Answering… until confirmed and retry after refusal", async ({
	page,
	request,
	context,
}) => {
	const id = await agentId(request, "name=omp@apparish");
	await setupPasskey(page, request, context);
	await mockRealtime(request, { action: "interaction", id, kind: "confirm" });
	await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id)}`);
	const card = page.locator(".prompt-inline .interaction-card");
	await faults(request, {
		rules: [{ method: "POST", path: "/approvals/", fail: 500, count: 1 }],
	});
	const yes = card.getByRole("button", { name: /^Yes( · Face ID)?$/ });
	await yes.click();
	await proveInSheet(page);
	await expect(card.getByRole("alert")).toBeVisible();
	await faults(request, {
		rules: [{ method: "POST", path: "/approvals/", beforeMs: 1200 }],
	});
	await yes.click();
	await expect(card.getByRole("status")).toContainText("Answering…");
	await expect(page.locator(".prompt-outcome")).toContainText("Confirmed by", {
		timeout: 10_000,
	});
});

test("Stop says Stopping… until daemon answers and hover prefetches transcripts", async ({
	page,
	request,
	context,
}) => {
	const list = (
		await apiGet<AgentsPage>(
			request,
			`/api/v1/agents?selector=${encodeURIComponent("status=busy")}&limit=500&sort=name`,
		)
	).items;
	const busy = list.find((a) => a.canStop && !a.name.startsWith("apparish"))!;
	await setupPasskey(page, request, context);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(busy.id)}`);
	await faults(request, {
		rules: [{ method: "POST", path: `/agents/${busy.id}/stop`, hold: "stop" }],
	});
	await page.getByRole("button", { name: "Stop", exact: true }).click();
	const confirm = page.getByRole("alertdialog", { name: "Confirm stop" });
	await confirm.getByRole("button", { name: "Stop this turn" }).click();
	await proveInSheet(page);
	await expect.poll(() => held(request, "stop")).toBe(1);
	await expect(
		confirm.getByRole("button", { name: "Stopping…" }),
	).toBeDisabled();
	await release(request, "stop");
	await expect(page.locator(".toast")).toHaveText(
		`Stopped ${busy.name}'s turn`,
	);

	await page.goto("/");
	await page.locator('[data-node="m:studio/p:apparish"] .chev').click();
	const row = page
		.locator(".tree [data-agent]", { hasText: "codex@apparish" })
		.first();
	const id = await row.getAttribute("data-agent");
	await faults(request, {
		rules: [
			{ method: "GET", path: `/agents/${id}/transcript`, beforeMs: 1500 },
		],
	});
	await row.hover();
	await page.waitForTimeout(1800);
	await row.click();
	await expect(page.locator(".ds-turn").first()).toBeVisible({ timeout: 700 });
	await expect(page.locator(".transcript-skel")).toHaveCount(0);
});
