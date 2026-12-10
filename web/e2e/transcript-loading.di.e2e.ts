import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { apiGet, isPhone, mockPost, mockRealtime } from "./helpers.ts";

/**
 * Opening an agent whose transcript the daemon has not found yet (a session
 * file not written, a lookup that missed, a slow home node) shows loading,
 * never "no transcript", and the transcript as soon as it is found. Only a
 * harness that keeps none says so. The mock holds a transcript back with
 * `/__mock/realtime` `transcript-missing`.
 */

async function setup(page: Page, waitMs: number, pollMs = 100) {
	await page.addInitScript(
		([wait, poll]) => {
			const w = window as { __pulsarE2E?: Record<string, unknown> };
			w.__pulsarE2E = {
				...(w.__pulsarE2E ?? {}),
				transcriptWaitMs: wait,
				transcriptPollMs: poll,
			};
		},
		[waitMs, pollMs] as const,
	);
}

const nextPage = (page: Page, id: string) =>
	page.waitForRequest((r) =>
		r.url().includes(`/agents/${encodeURIComponent(id)}/transcript`),
	);

const NEVER = 3_600_000;

const frames = (request: APIRequestContext, id: string) =>
	apiGet<{ frames: number; watching: number }>(
		request,
		`/api/v1/__mock/transcript-frames?id=${encodeURIComponent(id)}`,
	);

async function freshAgent(request: APIRequestContext): Promise<string> {
	const { id } = await mockRealtime(request, {
		action: "add-agent",
		harness: "claude",
		name: `tl-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`,
	});
	return id!;
}

async function watchForNone(page: Page) {
	await page.addInitScript(() => {
		const w = window as { __sawNone?: string };
		const check = () => {
			const text = document.body?.textContent ?? "";
			if (/doesn't share|No transcript for this/.test(text))
				w.__sawNone ??= text.slice(0, 200);
		};
		new MutationObserver(check).observe(document, {
			subtree: true,
			childList: true,
			characterData: true,
		});
	});
}

const sawNone = (page: Page) =>
	page.evaluate(() => (window as { __sawNone?: string }).__sawNone ?? null);

const open = (page: Page, id: string) =>
	page.goto(`/#/a/${encodeURIComponent(id)}`);

const events = (page: Page) => page.locator(".transcript .ev");
const skeleton = (page: Page) => page.locator(".transcript-skel");
const notice = (page: Page) => page.locator("[data-transcript-missing]");

test.afterAll(async ({ request }) => {
	await mockRealtime(request, { action: "restore" });
});

test("a transcript not found yet loads, then shows once found", async ({
	page,
	request,
}) => {
	const id = await freshAgent(request);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: "not_found",
	});
	await setup(page, NEVER);
	await watchForNone(page);
	await open(page, id);
	await expect(skeleton(page)).toBeVisible();
	await nextPage(page, id);
	await nextPage(page, id);
	await expect(skeleton(page)).toBeVisible();
	await expect(notice(page)).toHaveCount(0);
	await expect(events(page)).toHaveCount(0);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: null,
	});
	await expect(events(page).filter({ visible: true }).first()).toBeVisible();
	await expect(skeleton(page)).toHaveCount(0);
	await expect(notice(page)).toHaveCount(0);
	expect(await sawNone(page)).toBeNull();
});

test("found while the stream is quiet: the poll alone shows it", async ({
	page,
	request,
}) => {
	const id = await freshAgent(request);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: "not_found",
		quiet: true,
	});
	await setup(page, NEVER);
	await watchForNone(page);
	await open(page, id);
	await expect(skeleton(page)).toBeVisible();
	await expect.poll(async () => (await frames(request, id)).watching).toBe(1);
	await nextPage(page, id);
	await nextPage(page, id);
	await expect(events(page)).toHaveCount(0);
	const found = page.waitForResponse(
		async (r) =>
			r.url().includes(`/agents/${encodeURIComponent(id)}/transcript`) &&
			((await r.json()) as { available: boolean }).available,
	);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: null,
		quiet: true,
	});
	await found;
	await expect(events(page).filter({ visible: true }).first()).toBeVisible();
	await expect(notice(page)).toHaveCount(0);
	expect(await frames(request, id)).toEqual({ frames: 0, watching: 1 });
	expect(await sawNone(page)).toBeNull();
});

test("a slow page shows loading, never the notice", async ({
	page,
	request,
}) => {
	const id = await freshAgent(request);
	await mockPost(request, "faults", {
		rules: [{ method: "GET", path: `/agents/${id}/transcript`, hold: id }],
	});
	try {
		await setup(page, NEVER);
		await watchForNone(page);
		await open(page, id);
		await expect
			.poll(
				async () =>
					(
						await apiGet<{ waiting: number }>(
							request,
							`/api/v1/__mock/held?hold=${encodeURIComponent(id)}`,
						)
					).waiting,
			)
			.toBeGreaterThan(0);
		await expect(skeleton(page)).toBeVisible();
		await expect(notice(page)).toHaveCount(0);
		await mockPost(request, "release", { hold: id });
		await expect(events(page).filter({ visible: true }).first()).toBeVisible();
		expect(await sawNone(page)).toBeNull();
		await expect(notice(page)).toHaveCount(0);
	} finally {
		await mockPost(request, "faults", {});
	}
});

test("still not found: the reason, with Retry", async ({ page, request }) => {
	const id = await freshAgent(request);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: "no_session",
	});
	await setup(page, 0, NEVER);
	await watchForNone(page);
	await open(page, id);
	const n = notice(page);
	await expect(n).toHaveAttribute("data-transcript-missing", "no_session");
	await expect(n).toContainText("No transcript yet.");
	await expect(n).toContainText("hasn't started a session for this agent");
	await expect(skeleton(page)).toHaveCount(0);
	const retry = n.getByRole("button", { name: "Retry" });
	const asked = nextPage(page, id);
	if (isPhone()) await retry.tap();
	else await retry.click();
	await asked;
	await expect(n).toHaveAttribute("data-transcript-missing", "no_session");
	await expect(events(page)).toHaveCount(0);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: null,
	});
	await expect(events(page).filter({ visible: true }).first()).toBeVisible();
	await expect(notice(page)).toHaveCount(0);
	expect(await sawNone(page)).toBeNull();
});

test("a harness that keeps no transcript says so plainly", async ({
	page,
	request,
}) => {
	const id = await freshAgent(request);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: "unsupported",
	});
	await open(page, id);
	const n = notice(page);
	await expect(n).toHaveAttribute("data-transcript-missing", "unsupported");
	await expect(n).toHaveText(
		"No transcript for this agent. You can still message it; replies show here.",
	);
	await expect(skeleton(page)).toHaveCount(0);
	await expect(page.locator(".composer-input")).toBeVisible();
});
