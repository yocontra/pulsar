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
		for (const k of ["x", "y", "width", "height"] as const)
			expect(
				Math.abs(x[k] - b[i]![k]),
				`${what} #${i} ${k}`,
			).toBeLessThanOrEqual(1);
	});
}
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

test("desktop shell, home, and session header skeletons match loaded geometry within 1 px", async ({
	page,
	request,
}) => {
	await page.route("**/api/v1/attention**", (r) =>
		r.fulfill({ json: { items: [], total: 0 } }),
	);
	await page.route("**/api/v1/events**", (r) =>
		r.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
	);
	const release = hold(page, "**/api/v1/hello", async (r) => {
		const res = await r.fetch();
		const h: Hello = await res.json();
		h.features = [...h.features.filter((f) => f !== "hosted"), "hosted"];
		await r.fulfill({ response: res, json: h });
	});
	const measure = async (rows: string) => ({
		logo: await boxes(page.locator(".d-brand img")),
		nav: await boxes(page.locator(".d-nav .d-nav-item")),
		filter: await boxes(page.locator(".d-filter-wrap .d-input")),
		tree: await boxes(page.locator(".d-side .tree")),
		head: await boxes(page.locator(".d-main .d-page-head")),
		rows: await boxes(page.locator(rows), 4),
	});
	await page.goto("/");
	const skel = page.locator('.d-app[aria-busy="true"]');
	await expect(skel).toBeVisible();
	const [before, placeholders] = [
		await measure(".d-main .d-card > li"),
		await boxes(page.locator(".d-brand .d-skel-slot")),
	];
	release();
	await expect(page.locator('[data-node="m:studio"]')).toBeVisible();
	await expect(page.locator(".d-main .d-card > li")).toHaveCount(10);
	const after = await measure(".d-main .d-card > li");
	near(
		placeholders,
		await boxes(page.locator(".d-brand button")),
		"header controls",
	);
	for (const k of Object.keys(before) as (keyof typeof before)[])
		near(before[k], after[k], k);

	const releaseHead = hold(page, /\/_app\/SessionDesktop\.[^/]+\.js$/);
	await page.goto(
		`/#/a/${encodeURIComponent(await agentId(request, "name=apparish-auth"))}`,
	);
	const head = page.locator(".d-session-head");
	await expect(head).toHaveAttribute("aria-busy", "true");
	const skelHead = await boxes(head);
	releaseHead();
	await expect(page.locator(".session-header h1")).toHaveText("apparish-auth");
	near(skelHead, await boxes(head), "header");
});
