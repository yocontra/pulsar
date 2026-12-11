import { expect, test } from "../fixtures.ts";
import { REAL_CONTROL, realAgents, realHello } from "./helpers.ts";

const TLS = `https://localhost:${process.env.PULSAR_REAL_TLS_PORT}`;

test.use({ ignoreHTTPSErrors: true });

test("the app loads and stays live over HTTP/2 @real", async ({
	page,
	request,
}) => {
	const h = await realHello(request, TLS);
	await page.goto(`${TLS}/`);
	await expect(page.locator(`[data-node="m:${h.machineId}"]`)).toBeVisible();
	const protocols = await page.evaluate(() => {
		const nav = performance.getEntriesByType(
			"navigation",
		)[0] as PerformanceNavigationTiming;
		const api = (
			performance.getEntriesByType("resource") as PerformanceResourceTiming[]
		).filter((e) => e.name.includes("/api/v1/"));
		return {
			nav: nav.nextHopProtocol,
			api: [...new Set(api.map((e) => e.nextHopProtocol))],
		};
	});
	expect(protocols.nav).toBe("h2");
	expect(protocols.api).toEqual(["h2"]);
	const { fixer } = await realAgents(request);
	await page.goto(`${TLS}/#/a/${encodeURIComponent(fixer)}`);
	await expect(page.locator(".session-header h1")).toHaveText("fixer");
	await expect(page.locator(".d-app")).toBeVisible();
	const text = `over h2 ${Date.now()}`;
	await request.post(`${REAL_CONTROL}/append?text=${encodeURIComponent(text)}`);
	await expect(page.getByText(text)).toBeVisible({ timeout: 10_000 });
});
