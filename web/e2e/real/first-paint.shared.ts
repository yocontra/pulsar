import type { APIRequestContext, Page, Route } from "@playwright/test";
import { expect } from "../fixtures.ts";
import { realHello } from "./helpers.ts";

async function holdApi(page: Page) {
	const held: Route[] = [];
	let open = false;
	await page.route("**/api/v1/**", (route) => {
		if (open) return route.continue();
		held.push(route);
	});
	return {
		count: () => held.length,
		release: async () => {
			open = true;
			for (const r of held.splice(0)) await r.continue().catch(() => {});
		},
	};
}

export async function revisitPaintsFromSnapshot(
	page: Page,
	request: APIRequestContext,
	{ phone = false }: { phone?: boolean } = {},
) {
	const h = await realHello(request);
	const machine = page.locator(`[data-node="m:${h.machineId}"]`);
	await page.goto("/");
	await expect(machine).toBeVisible();
	await expect
		.poll(() => page.evaluate(() => localStorage.getItem("pulsar.snapshot")))
		.not.toBeNull();
	await page.evaluate(() => {
		const s = JSON.parse(localStorage.getItem("pulsar.snapshot")!);
		const top = s.nodes.find(
			(n: { id: string }) => n.id === s.branches[""].ids[0],
		);
		s.nodes.push({
			...top,
			id: "m:gone",
			label: "gone-machine",
			machineId: "gone",
		});
		s.branches[""].ids.push("m:gone");
		localStorage.setItem("pulsar.snapshot", JSON.stringify(s));
	});
	const asked = await page.evaluate(
		() =>
			(
				JSON.parse(localStorage.getItem("pulsar.snapshot")!) as {
					attention: { agent: { name: string } }[];
				}
			).attention,
	);
	expect(asked.map((a) => a.agent.name)).toContain("docs-writer");
	const api = await holdApi(page);
	await page.reload();
	await expect(machine).toBeVisible();
	await expect(page.locator('[data-node="m:gone"]')).toBeVisible();
	if (phone) {
		const n = asked.length;
		await expect(
			page.getByTestId("needs-summary").getByRole("button", {
				name: `${n} ${n === 1 ? "needs" : "need"} you`,
				exact: true,
			}),
		).toBeVisible();
	} else
		await expect(
			page
				.locator("[data-agent], .d-card-row")
				.filter({ hasText: "docs-writer" })
				.first(),
		).toBeVisible();
	expect(api.count()).toBeGreaterThan(0);
	await api.release();
	await expect(page.locator('[data-node="m:gone"]')).toHaveCount(0);
	await expect(machine).toBeVisible();
}
