import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { apiGet, isPhone, mockPost, mockRealtime } from "./helpers.ts";

const NEVER = 3_600_000;
const setup = (page: Page, waitMs: number, pollMs = 100) =>
	page.addInitScript(
		([w, p]) => {
			const win = window as { __pulsarE2E?: Record<string, unknown> };
			win.__pulsarE2E = {
				...(win.__pulsarE2E ?? {}),
				transcriptWaitMs: w,
				transcriptPollMs: p,
			};
		},
		[waitMs, pollMs] as const,
	);
const nextPage = (page: Page, id: string) =>
	page.waitForRequest((r) =>
		r.url().includes(`/agents/${encodeURIComponent(id)}/transcript`),
	);
const freshAgent = async (request: APIRequestContext) =>
	(
		await mockRealtime(request, {
			action: "add-agent",
			harness: "claude",
			name: `tl-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`,
		})
	).id!;
const watchForNone = (page: Page) =>
	page.addInitScript(() => {
		const w = window as { __sawNone?: string };
		new MutationObserver(() => {
			const text = document.body?.textContent ?? "";
			if (/doesn't share|No transcript for this/.test(text))
				w.__sawNone ??= text.slice(0, 200);
		}).observe(document, {
			subtree: true,
			childList: true,
			characterData: true,
		});
	});

const open = (page: Page, id: string) =>
	page.goto(`/#/a/${encodeURIComponent(id)}`);
const events = (page: Page) => page.locator(".transcript .ev");
const skeleton = (page: Page) => page.locator(".transcript-skel");
const notice = (page: Page) => page.locator("[data-transcript-missing]");
const sawNone = (page: Page) =>
	page.evaluate(() => (window as { __sawNone?: string }).__sawNone ?? null);

test.afterAll(({ request }) => mockRealtime(request, { action: "restore" }));

test("transcript polling transitions from loading to events without false empty notice", async ({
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
	await expect(notice(page)).toHaveCount(0);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: null,
	});
	await expect(events(page).filter({ visible: true }).first()).toBeVisible();
	await expect(skeleton(page)).toHaveCount(0);
	expect(await sawNone(page)).toBeNull();
});

test("slow held transcript keeps loading skeleton visible until released", async ({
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
	} finally {
		await mockPost(request, "faults", {});
	}
});

test("missing reason supports Retry recovery and unsupported notice", async ({
	page,
	request,
}) => {
	const id = await freshAgent(request);
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: "no_session",
		quiet: true,
	});
	await setup(page, 0, NEVER);
	if (isPhone())
		await page.addInitScript(() => {
			document.addEventListener(
				"ionViewDidEnter",
				(event) => {
					if (event.target instanceof HTMLElement)
						event.target.dataset.entered = "true";
				},
				true,
			);
		});
	await open(page, id);
	await expect(notice(page)).toHaveAttribute(
		"data-transcript-missing",
		"no_session",
	);
	// Release the transcript before Retry so its response contains the recovered page.
	await mockRealtime(request, {
		action: "transcript-missing",
		id,
		missing: null,
	});
	const banner = isPhone()
		? page.locator('.ion-page[data-entered="true"] [data-transcript-missing]')
		: notice(page);
	const retry = banner.getByRole("button", { name: "Retry" });
	await Promise.all([
		nextPage(page, id),
		isPhone() ? retry.tap() : retry.click(),
	]);
	await expect(events(page).filter({ visible: true }).first()).toBeVisible();
	await expect(notice(page)).toHaveCount(0);

	const id2 = await freshAgent(request);
	await mockRealtime(request, {
		action: "transcript-missing",
		id: id2,
		missing: "unsupported",
	});
	await open(page, id2);
	await expect(notice(page)).toHaveText(
		"No transcript for this agent. You can still message it; replies show here.",
	);
	await expect(page.locator(".composer-input")).toBeVisible();
});
