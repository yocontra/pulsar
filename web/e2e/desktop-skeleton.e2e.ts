import type { Locator, Page, Route } from "@playwright/test";
import type { Hello } from "../src/api/types.ts";
import { agentId, expect, test } from "./fixtures.ts";

type Box = { x: number; y: number; width: number; height: number };

const boxes = async (l: Locator, n?: number): Promise<Box[]> => {
	const all = await l.evaluateAll((els) =>
		els.map((e) => {
			const r = e.getBoundingClientRect();
			return { x: r.x, y: r.y, width: r.width, height: r.height };
		}),
	);
	return n === undefined ? all : all.slice(0, n);
};

function near(a: Box[], b: Box[], what: string) {
	expect(a.length, `${what}: count`).toBe(b.length);
	a.forEach((x, i) => {
		const y = b[i]!;
		for (const k of ["x", "y", "width", "height"] as const)
			expect(
				Math.abs(x[k] - y[k]),
				`${what} #${i} ${k}: ${x[k]} vs ${y[k]}`,
			).toBeLessThanOrEqual(1);
	});
}

const silencePool = async (page: Page) => {
	await page.route("**/api/v1/attention**", (r) =>
		r.fulfill({ json: { items: [], total: 0 } }),
	);
	await page.route("**/api/v1/events**", (r) =>
		r.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
	);
};

const hold = (
	page: Page,
	pat: string | RegExp,
	mutate?: (r: Route) => Promise<void>,
) => {
	let release!: () => void;
	const p = new Promise<void>((res) => {
		release = res;
	});
	void page.route(pat, async (r) => {
		await p;
		if (mutate) await mutate(r);
		else await r.continue();
	});
	return () => release();
};

const measureChrome = async (page: Page) => ({
	logo: await boxes(page.locator(".d-brand img")),
	name: await boxes(page.locator(".d-brand-name")),
	nav: await boxes(page.locator(".d-nav .d-nav-item")),
	filter: await boxes(page.locator(".d-filter-wrap .d-input")),
	foot: await boxes(page.locator(".d-side-foot")),
	tree: await boxes(page.locator(".d-side .tree")),
});

test.describe("desktop skeletons", () => {
	test("the shell skeleton matches the loaded sidebar within 1 px", async ({
		page,
	}) => {
		await silencePool(page);
		const release = hold(page, "**/api/v1/hello", async (r) => {
			const res = await r.fetch();
			const h: Hello = await res.json();
			h.features = [...h.features.filter((f) => f !== "hosted"), "hosted"];
			await r.fulfill({ response: res, json: h });
		});
		await page.goto("/");
		const skel = page.locator('.d-app[aria-busy="true"]');
		await expect(skel).toBeVisible();
		const before = await measureChrome(page);
		const placeholders = await boxes(page.locator(".d-brand .d-skel-slot"));
		const skelRows = await boxes(page.locator(".d-side .vrow .d-skel-row"), 6);
		release();
		await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
		await expect(skel).toHaveCount(0);
		const after = await measureChrome(page);
		const controls = page.locator(".d-brand button");
		expect(
			await controls.evaluateAll((xs) =>
				xs.map((i) => i.getAttribute("aria-label")),
			),
		).toEqual([
			"Hosted agents",
			"New agent",
			"Rooms",
			"Flight Deck",
			"Usage",
			"Open on phone",
		]);
		near(placeholders, await boxes(controls), "header controls");
		for (const k of Object.keys(before) as (keyof typeof before)[])
			near(before[k], after[k], k);
		near(
			skelRows,
			await boxes(page.locator(".d-side .vrow .d-row.node"), 6),
			"tree row",
		);
	});

	test("the session header and home skeletons match loaded geometry within 1 px", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		const releaseHead = hold(page, /\/_app\/SessionDesktop\.[^/]+\.js$/);
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		const head = page.locator(".d-session-head");
		await expect(head).toHaveAttribute("aria-busy", "true");
		const skelHead = await boxes(head);
		releaseHead();
		await expect(page.locator(".session-header h1")).toHaveText(
			"apparish-auth",
		);
		near(skelHead, await boxes(page.locator(".d-session-head")), "header");

		const releaseHome = hold(page, "**/api/v1/hello");
		await page.goto("/");
		await expect(page.locator('.d-app[aria-busy="true"]')).toBeVisible();
		const main = async () => ({
			head: await boxes(page.locator(".d-main .d-page-head")),
			rows: [
				...(await boxes(page.locator(".d-main .d-card"), 1)),
				...(await boxes(page.locator(".d-main .d-card > li"), 4)),
			],
		});
		const before = await main();
		releaseHome();
		await expect(page.locator(".d-main .d-card > li")).toHaveCount(10);
		const after = await main();
		for (const k of Object.keys(before) as (keyof typeof before)[])
			near(before[k], after[k], `home ${k}`);
	});
});
