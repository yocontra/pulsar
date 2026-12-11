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

/**
 * Optimistic rendering on a slow, failing network:
 * the mock delays or fails chosen requests (`/__mock/faults`) and echoes
 * sends into the transcript as a harness does. Feedback must be instant,
 * a failure must roll back with Retry, and the echo must never duplicate
 * the bubble, whether it lands before or after the send's response.
 */

interface Rule {
	method?: string;
	path: string;
	count?: number;
	beforeMs?: number;
	afterMs?: number;
	fail?: number;
	failAfter?: number;
	/** Wait until `release(name)`; `held(name)` counts the waiting requests. */
	hold?: string;
}

async function faults(
	request: APIRequestContext,
	body: { rules?: Rule[]; echoMs?: number; echoHold?: string } = {},
) {
	await mockPost(request, "faults", body);
}

/** How many requests wait on a `hold` rule now (they are still pending). */
async function held(request: APIRequestContext, name: string) {
	return (
		await apiGet<{ waiting: number }>(
			request,
			`/api/v1/__mock/held?hold=${encodeURIComponent(name)}`,
		)
	).waiting;
}

/** Lets the requests a `hold` rule keeps waiting go. */
async function release(request: APIRequestContext, name: string) {
	await mockPost(request, "release", { hold: name });
}

test.afterEach(async ({ request, errors }) => {
	await faults(request);
	// The browser logs each injected failure; any other console error still fails.
	const injected =
		/^Failed to load resource: the server responded with a status of 50[023]/;
	for (let i = errors.length - 1; i >= 0; i--)
		if (injected.test(errors[i]!)) errors.splice(i, 1);
});

/** Opens an agent's session and waits for its transcript. */
async function openSession(page: Page, id: string) {
	await page.goto(`/#/a/${encodeURIComponent(id)}`);
	await expect(page.locator(".session-header h1")).toBeVisible();
	await expect(page.locator(".transcript-skel")).toHaveCount(0, {
		timeout: 15_000,
	});
}

/**
 * The sent messages holding this text (optimistic or echoed): the
 * operator's own bubble, or the app's line for an unproven send.
 */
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
	test("the bubble shows at once on a slow send, then the echo replaces it (echo after the response)", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		// The send waits until released, and its echo until released after
		// it: each state is checked while it holds, with no timing budget.
		await faults(request, {
			rules: [{ method: "POST", path: "/send", hold: "send" }],
			echoHold: "echo",
		});
		const text = `slow send ${Date.now()}`;
		await send(page, text);
		// "At once": the bubble shows while the request surely is pending.
		await expect(bubbles(page, text)).toHaveCount(1);
		await expect(page.locator('[data-send-state="sending"]')).toBeVisible();
		await expect.poll(() => held(request, "send")).toBe(1);
		// The box is free for the next message at once.
		await expect(page.locator(".composer-input")).toHaveValue("");
		await expect
			.poll(() =>
				page.evaluate(
					(text) =>
						Object.keys(sessionStorage).some(
							(key) =>
								key.startsWith("pulsar:draft:") &&
								sessionStorage.getItem(key)?.includes(text),
						),
					text,
				),
			)
			.toBe(true);
		// Reopening the composer while the first POST is pending must not make
		// the submitted checkpoint editable with a second client id.
		const other = await agentId(request, "name=apparish-auth");
		// Let the old session's transcript attach after we return. Both
		// transcripts share a stream, and a late GET can move the server's
		// subscription away from the open session.
		let releaseOther!: () => void;
		const otherGate = new Promise<void>((resolve) => {
			releaseOther = resolve;
		});
		let otherStarted = false;
		await page.route(
			(url) =>
				url.pathname ===
					`/api/v1/agents/${encodeURIComponent(other)}/transcript` &&
				url.searchParams.has("stream"),
			async (route) => {
				otherStarted = true;
				await otherGate;
				await route.continue();
			},
		);
		for (const target of [other, id]) {
			await page.evaluate((target) => {
				location.hash = `#/a/${encodeURIComponent(target)}`;
			}, target);
			await expect(page.locator(".composer-input")).toHaveValue("");
			if (target === other) {
				await expect(bubbles(page, text)).toHaveCount(0);
				await expect.poll(() => otherStarted).toBe(true);
			}
		}
		await expect(bubbles(page, text)).toHaveCount(1);
		const nextDraft = "A separate unsent draft";
		await page.locator(".composer-input").fill(nextDraft);
		// The response: Sending… ends; the echo is not in yet.
		await release(request, "send");
		await expect(page.locator('[data-send-state="sending"]')).toHaveCount(0);
		await expect.poll(() => held(request, "echo")).toBe(1);
		await expect(echoed(page, text)).toHaveCount(0);
		await expect(bubbles(page, text)).toHaveCount(1);
		// The echo carries the message id: it takes the bubble's place.
		const otherPage = page.waitForResponse((response) =>
			response
				.url()
				.includes(`/${encodeURIComponent(other)}/transcript?stream=`),
		);
		releaseOther();
		await otherPage;
		await release(request, "echo");
		await expect(echoed(page, text)).toHaveCount(1);
		await expect(
			page.locator(".ds-turn[data-msg-id^='local:']", { hasText: text }),
		).toHaveCount(0);
		await expect(bubbles(page, text)).toHaveCount(1);
		await expect(page.locator(".composer-input")).toHaveValue(nextDraft);
		// One state line, under that bubble: the receipts' state now.
		const note = bubbles(page, text).locator(".ds-delivery");
		await expect(note).toHaveText(/^(Sent|Delivered|Read|Replied)/);
		await expect(page.locator(".ds-delivery")).toHaveCount(1);
		await expect(page.locator(".ds-send-state")).toHaveCount(0);
	});

	test("an earlier delivery failure stays with its bubble after a newer send", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		const first = `first delivery ${Date.now()}`;
		const second = `second delivery ${Date.now()}`;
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
		await send(page, second);
		await expect(echoed(page, second)).toHaveCount(1);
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
	});

	test("an echo that lands before the response leaves one bubble", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		// Handled at once (echo after 100 ms), response held 2.5 s.
		await faults(request, {
			rules: [{ method: "POST", path: "/send", afterMs: 2500 }],
			echoMs: 100,
		});
		const text = `echo first ${Date.now()}`;
		await send(page, text);
		await expect(bubbles(page, text)).toHaveCount(1, { timeout: 1000 });
		// The echo arrives while the send is in flight: still one bubble.
		await page.waitForTimeout(1200);
		await expect(bubbles(page, text)).toHaveCount(1);
		await page.waitForTimeout(2000);
		await expect(bubbles(page, text)).toHaveCount(1);
		await expect(page.locator('[data-send-state="sending"]')).toHaveCount(0);
	});

	test("a failed send stays as Not sent with Retry; Retry sends it once", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		await faults(request, {
			rules: [{ method: "POST", path: "/send", fail: 503, count: 1 }],
			echoMs: 100,
		});
		const text = `fails once ${Date.now()}`;
		await send(page, text);
		const failed = page.locator('[data-send-state="failed"]');
		await expect(failed).toContainText("Not sent");
		await expect(bubbles(page, text)).toHaveCount(1);
		await failed.getByRole("button", { name: "Retry" }).click();
		await expect(failed).toHaveCount(0);
		await expect(echoed(page, text)).toHaveCount(1, { timeout: 5000 });
		await expect(bubbles(page, text)).toHaveCount(1);
	});

	test("a lost response, then Retry: the daemon sends it once (client id)", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		// The send is handled (and echoed), but its response is lost.
		await faults(request, {
			rules: [{ method: "POST", path: "/send", failAfter: 502, count: 1 }],
			// The echo lands after the failure shows (a fast echo would mark
			// the bubble sent first).
			echoMs: 1500,
		});
		const text = `lost response ${Date.now()}`;
		await send(page, text);
		await expect(page.locator('[data-send-state="failed"]')).toBeVisible();
		await page
			.locator('[data-send-state="failed"]')
			.getByRole("button", { name: "Retry" })
			.click();
		await page.waitForTimeout(3500);
		// A second send would echo a second line.
		await expect(bubbles(page, text)).toHaveCount(1);
		await expect(page.locator(".ds-send-state")).toHaveCount(0);
	});

	test("Delete removes a failed bubble", async ({ page, request }) => {
		const id = await agentId(request, "name=codex@apparish");
		await openSession(page, id);
		await faults(request, {
			rules: [{ method: "POST", path: "/send", fail: 500, count: 1 }],
		});
		const text = `deleted ${Date.now()}`;
		await send(page, text);
		const failed = page.locator('[data-send-state="failed"]');
		await failed.getByRole("button", { name: "Delete" }).click();
		await expect(bubbles(page, text)).toHaveCount(0);
		await page.reload();
		await expect(page.locator(".composer-input")).toHaveValue("");
	});

	test("a send to several agents shows Sending… and, on failure, an error with Retry", async ({
		page,
		request,
	}) => {
		await page.goto("/");
		await page.locator('[data-node="m:studio/p:apparish"] .row-main').click();
		await expect(page.locator(".scope h1")).toBeVisible();
		await faults(request, {
			rules: [
				{ method: "POST", path: "/send", beforeMs: 1500, fail: 503, count: 2 },
			],
		});
		await page
			.locator(".scope .composer-input")
			.fill("several recipients, slow and failing");
		await page.keyboard.press("ControlOrMeta+Enter");
		// The dry run is slow too: the composer says so at once.
		await expect(page.getByRole("status").filter({ hasText: /…/ })).toBeVisible(
			{ timeout: 1000 },
		);
		const alert = page.locator(".composer .error");
		await expect(alert).toBeVisible({ timeout: 8000 });
		// The text is back in the box.
		await expect(page.locator(".scope .composer-input")).toHaveValue(
			"several recipients, slow and failing",
		);
	});
});

const change = mockRealtime;

test.describe("broadcast builder", () => {
	test("a reconfirmed broadcast gets a new client ID and a network retry keeps it", async ({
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
		await page
			.getByLabel("Broadcast message")
			.fill("Check the revised audience");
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
		expect(ids[0]).toBeTruthy();
		expect(ids[1]).toBeTruthy();
		expect(ids[1]).not.toBe(ids[0]);
		expect(ids[2]).toBe(ids[1]);
		const expectedConflict = errors.findIndex((line) =>
			/^Failed to load resource: the server responded with a status of 409/.test(
				line,
			),
		);
		if (expectedConflict >= 0) errors.splice(expectedConflict, 1);
	});

	test("Send says Checking…/Sending…; a failure shows Retry, and Retry sends it once", async ({
		page,
		request,
	}) => {
		await page.goto(
			`/#/broadcast?s=${encodeURIComponent("project=apparish machine=studio")}`,
		);
		const sendBtn = page.locator(".bc-send-btn");
		await expect(sendBtn).toContainText(/Send to \d+/, { timeout: 15_000 });
		// The dry run goes through (slowly); the real send fails once.
		await faults(request, {
			rules: [
				{ method: "POST", path: "/send", beforeMs: 800, count: 1 },
				{ method: "POST", path: "/send", fail: 503, count: 1 },
			],
		});
		await page.locator("#bc-body").fill(`builder retry ${Date.now()}`);
		await sendBtn.click();
		await expect(sendBtn).toContainText(/Checking…|Sending…/, {
			timeout: 1000,
		});
		// A wide send asks first (inline or in a dialog): confirm it.
		await page
			.getByRole("alertdialog")
			.getByRole("button", { name: /^(Confirm send to|Send to) \d+/ })
			.click({ timeout: 8000 });
		const alert = page.locator(".bc-error");
		await expect(alert).toBeVisible({ timeout: 8000 });
		await alert.getByRole("button", { name: "Retry" }).click();
		await expect(alert).toHaveCount(0, { timeout: 8000 });
	});
});

test.describe("answers are never optimistic", () => {
	test("an answer says Answering… until the daemon confirms, then its outcome", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=omp@apparish");
		await setupPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "confirm" });
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id)}`);
		const card = page.locator(".prompt-inline .interaction-card");
		await expect(card).toBeVisible({ timeout: 15_000 });
		await faults(request, {
			rules: [{ method: "POST", path: "/approvals/", beforeMs: 2500 }],
		});
		await card.getByRole("button", { name: /^Yes( · Face ID)?$/ }).click();
		await proveInSheet(page);
		await expect(card.getByRole("status")).toContainText("Answering…");
		await expect(page.locator(".prompt-outcome")).toHaveCount(0);
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Confirmed by",
			{ timeout: 10_000 },
		);
	});

	test("a refused answer shows the error and leaves the prompt open to answer again", async ({
		page,
		request,
		context,
	}) => {
		const id = await agentId(request, "name=omp@apparish");
		await setupPasskey(page, request, context);
		await change(request, { action: "interaction", id, kind: "confirm" });
		await page.goto(`${localhostBase()}/#/approval/${encodeURIComponent(id)}`);
		const card = page.locator(".prompt-inline .interaction-card");
		await expect(card).toBeVisible({ timeout: 15_000 });
		await faults(request, {
			rules: [{ method: "POST", path: "/approvals/", fail: 500, count: 1 }],
		});
		const yes = card.getByRole("button", { name: /^Yes( · Face ID)?$/ });
		await yes.click();
		await proveInSheet(page);
		await expect(card.getByRole("alert")).toBeVisible();
		await expect(page.locator(".prompt-outcome")).toHaveCount(0);
		await yes.click();
		await expect(page.locator(".prompt-outcome")).toContainText(
			"Confirmed by",
			{ timeout: 10_000 },
		);
	});
});

test.describe("Stop and navigation", () => {
	test("Stop says Stopping… until the daemon answers; the row is not idle before", async ({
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
		await expect(page.locator(".session-header h1")).toHaveText(busy.name);
		// The stop request waits until the test lets it go: what shows while
		// it is pending is checked with no timing budget.
		const stop = `/agents/${busy.id}/stop`;
		await faults(request, {
			rules: [{ method: "POST", path: stop, hold: "stop" }],
		});
		await page.getByRole("button", { name: "Stop", exact: true }).click();
		const confirm = page.getByRole("alertdialog", { name: "Confirm stop" });
		await confirm.getByRole("button", { name: "Stop this turn" }).click();
		await proveInSheet(page);
		await expect.poll(() => held(request, "stop")).toBe(1);
		await expect(
			confirm.getByRole("button", { name: "Stopping…" }),
		).toBeDisabled();
		// Not optimistic: the header says Stopping…, never Idle, until the answer.
		await expect(page.locator(".session-header [aria-live]")).toHaveText(
			"Stopping…",
		);
		await expect(page.locator(".session-header")).not.toContainText(/\bIdle\b/);
		expect(await held(request, "stop")).toBe(1);
		await release(request, "stop");
		await expect(page.locator(".toast")).toHaveText(
			`Stopped ${busy.name}'s turn`,
		);
	});

	test("a revisited session shows its transcript at once while it refetches", async ({
		page,
		request,
	}) => {
		const a = await agentId(request, "name=codex@apparish");
		const b = await agentId(request, "name=apparish-auth");
		await openSession(page, a);
		await openSession(page, b);
		// Past the query's 1 s staleTime (data/runtime.ts), so going back is
		// sure to refetch. A lower bound, not a race: waiting longer is fine.
		await page.waitForTimeout(1100);
		// The refetch waits until the test lets it go: the cached transcript
		// must show while it is still pending (no timing budget).
		await faults(request, {
			rules: [
				{ method: "GET", path: `/agents/${a}/transcript`, hold: "refetch" },
			],
		});
		await page.goBack();
		await expect.poll(() => held(request, "refetch")).toBe(1);
		await expect(page.locator(".ds-turn").first()).toBeVisible();
		await expect(page.locator(".transcript-skel")).toHaveCount(0);
		expect(await held(request, "refetch")).toBe(1);
		// Let it go: the refetch answers and the transcript stays.
		const refetched = page.waitForResponse((r) =>
			decodeURIComponent(new URL(r.url()).pathname).endsWith(
				`/agents/${a}/transcript`,
			),
		);
		await release(request, "refetch");
		expect((await refetched).ok()).toBe(true);
		await expect(page.locator(".ds-turn").first()).toBeVisible();
		await expect(page.locator(".transcript-skel")).toHaveCount(0);
	});

	test("hovering a row prefetches the session: it opens without a skeleton", async ({
		page,
		request,
	}) => {
		await page.goto("/");
		await page.locator('[data-node="m:studio/p:apparish"] .chev').click();
		const row = page
			.locator(".tree [data-agent]", { hasText: "codex@apparish" })
			.first();
		await expect(row).toBeVisible();
		const id = await row.getAttribute("data-agent");
		await faults(request, {
			rules: [
				{ method: "GET", path: `/agents/${id}/transcript`, beforeMs: 1500 },
			],
		});
		await row.hover();
		// The prefetch is in flight while the pointer rests; it lands in 1.5 s.
		await page.waitForTimeout(2200);
		await row.click();
		await expect(page.locator(".session-header h1")).toBeVisible();
		await expect(page.locator(".ds-turn").first()).toBeVisible({
			timeout: 700,
		});
		await expect(page.locator(".transcript-skel")).toHaveCount(0);
	});
});
