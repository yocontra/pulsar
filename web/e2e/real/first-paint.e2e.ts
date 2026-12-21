import { expect, test } from "../fixtures.ts";
import { revisitPaintsFromSnapshot } from "./first-paint.shared.ts";
import { realAgents, realHello } from "./helpers.ts";

test.describe("load path @real", () => {
	test("first reads start before app JS loads, each once @real", async ({
		page,
		request,
	}) => {
		const h = await realHello(request);
		await page.route("**/_app/*.js", async (route) => {
			await new Promise((ok) => setTimeout(ok, 400));
			await route.continue();
		});
		const [events, seen] = [[] as string[], [] as string[]];
		page.on("request", (r) => {
			const u = new URL(r.url());
			const path = u.pathname + u.search;
			if (path.startsWith("/api/v1/")) {
				seen.push(path);
				events.push(`request ${path}`);
			}
		});
		page.on("requestfinished", (r) => {
			if (/\/_app\/.*\.js$/.test(r.url())) events.push("app js loaded");
		});
		await page.goto("/");
		await expect(page.locator(`[data-node="m:${h.machineId}"]`)).toBeVisible();
		const firstJs = events.indexOf("app js loaded");
		const i = events.findIndex((e) =>
			e.startsWith("request /api/v1/bootstrap?"),
		);
		expect(i).toBeGreaterThanOrEqual(0);
		expect(i).toBeLessThan(firstJs);
		expect(seen.filter((p) => p.startsWith("/api/v1/bootstrap?"))).toHaveLength(
			1,
		);
		expect(seen.find((p) => p.startsWith("/api/v1/bootstrap?"))).toContain(
			"expand=default",
		);
		expect(
			seen.filter((p) =>
				/^\/api\/v1\/(?:hello|tree|attention|recent)(?:$|\?)/.test(p),
			),
		).toEqual([]);
		await expect(
			page.locator(`[data-node="m:${h.machineId}/p:demo"]`),
		).toBeVisible();
		expect(seen.filter((p) => p.includes("/children"))).toEqual([]);
	});

	test("revisit paints last screen before network answers (desktop) @real", async ({
		page,
		request,
	}) => {
		await revisitPaintsFromSnapshot(page, request);
	});
});

test("session messages don't wait for subscription round trip @real", async ({
	page,
	request,
}) => {
	const ids = await realAgents(request);
	// A page asks for `?stream=` only once the live stream is ready; the
	// first subscription carries that stream id.
	const ready = page.waitForRequest((r) =>
		r.url().includes("/api/v1/subscriptions/"),
	);
	await page.goto("/");
	await expect(page.locator(".d-card-row").first()).toBeVisible();
	await ready;
	let held = 0;
	await page.route("**/api/v1/subscriptions/*", async (route) => {
		held++;
		await new Promise((ok) => setTimeout(ok, 3000));
		await route.continue().catch(() => {});
	});
	const pages: string[] = [];
	page.on("request", (r) => {
		if (r.url().includes("/transcript")) pages.push(r.url());
	});
	const start = Date.now();
	await page.goto(`/#/a/${encodeURIComponent(ids.fixer)}`);
	await expect(
		page.locator(".ds-turn--assistant").filter({ hasText: /\w/ }).first(),
	).toBeVisible({ timeout: 2500 });
	expect(Date.now() - start).toBeLessThan(2500);
	await expect.poll(() => held).toBeGreaterThan(0);
	expect(pages[0]).toContain("stream=");
});
