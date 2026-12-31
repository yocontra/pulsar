import { isPhone } from "../helpers.ts";
import { describe, expect, test } from "./fixtures.ts";
import { realAgents, realHello } from "./helpers.ts";

describe("load path @real", () => {
	test("first reads start before app JS loads, each once @real", async ({
		browser,
		request,
	}) => {
		const h = await realHello(request);
		const seen: string[] = [];
		const events: string[] = [];
		await browser.route("**/_app/*.js", async (route) => {
			await new Promise((ok) => setTimeout(ok, 300));
			events.push("app js loaded");
			await route.continue();
		});
		await browser.route("**/api/v1/**", async (route) => {
			const u = new URL(route.request.url);
			const path = u.pathname + u.search;
			seen.push(path);
			events.push(`request ${path}`);
			await route.continue();
		});
		await browser.goto("/");
		await expect(
			browser.locator(`[data-node="m:${h.machineId}"]`),
		).toBeVisible();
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
			browser.locator(`[data-node="m:${h.machineId}/p:demo"]`),
		).toBeVisible();
		expect(seen.filter((p) => p.includes("/children"))).toEqual([]);
	});

	test("revisit paints last screen before network answers @real", {
		tags: ["phone"],
	}, async ({ browser, screen, request, services }) => {
		const h = await realHello(request);
		await browser.goto("/");
		const phone = await isPhone(browser);
		const known = phone
			? browser.locator(
					`[data-testid="wall-tile"][data-agent="${(await realAgents(request, services.real.controlUrl)).fixer}"]`,
				)
			: browser.locator(`[data-node="m:${h.machineId}"]`);
		const gone = phone
			? screen.getByTestId("wall-tile").filter({ hasText: "gone-agent" })
			: browser.locator('[data-node="m:gone"]');
		await expect(known).toBeVisible();
		await expect
			.poll(() =>
				browser.evaluate<string | null>(() =>
					localStorage.getItem("pulsar.snapshot"),
				),
			)
			.not.toBeNull();
		const asked = await browser.evaluate<string[]>(() => {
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
			s.recent.push({ ...s.recent[0], id: "gone", name: "gone-agent" });
			localStorage.setItem("pulsar.snapshot", JSON.stringify(s));
			return (s.attention as { agent: { name: string } }[]).map(
				(a) => a.agent.name,
			);
		});
		expect(asked).toContain("docs-writer");

		await expect
			.poll(() =>
				browser.evaluate<boolean, boolean>(async (isPhone) => {
					const db = await new Promise<IDBDatabase>((ok, fail) => {
						const r = indexedDB.open("pulsar.reads");
						r.onsuccess = () => ok(r.result);
						r.onerror = () => fail(r.error);
					});
					if (!db.objectStoreNames.contains("resources")) return false;
					const table = db
						.transaction("resources", "readwrite")
						.objectStore("resources");
					const keys = await new Promise<IDBValidKey[]>((ok) => {
						const r = table.getAllKeys();
						r.onsuccess = () => ok(r.result);
					});
					const prefix = isPhone ? '["agents","*","attention",100' : '["tree",';
					const key = keys.find((k) => String(k).startsWith(prefix));
					if (key === undefined) return false;
					const row = await new Promise<{
						data: {
							items?: { id: string }[];
							total?: number;
							pages?: { items: { id: string }[] }[];
						};
					}>((ok) => {
						const r = table.get(key);
						r.onsuccess = () => ok(r.result);
					});
					if (isPhone) {
						const items = row.data.pages![0]!.items;
						if (!items.some((a) => a.id === "gone"))
							items.push({ ...items[0], id: "gone", name: "gone-agent" } as {
								id: string;
							});
					} else {
						const items = row.data.items!;
						if (!items.some((n) => n.id === "m:gone"))
							items.push({
								...items[0],
								id: "m:gone",
								label: "gone-machine",
								machineId: "gone",
							} as { id: string });
						row.data.total = items.length;
					}
					await new Promise((ok) => {
						table.put(row, key).onsuccess = ok;
					});
					return true;
				}, phone),
			)
			.toBe(true);

		const gate = Promise.withResolvers<void>();
		let held = 0;
		let open = false;
		await browser.route("**/api/v1/**", async (route) => {
			if (!open) {
				held++;
				await gate.promise;
			}
			await route.continue().catch(() => {});
		});
		await browser.reload();
		await expect(known).toBeVisible();
		await expect(gone).toBeVisible();
		if (phone) {
			await expect(screen.getByTestId("tab-needs")).toHaveAttribute(
				"aria-label",
				`Inbox, ${asked.length}`,
			);
		} else {
			await expect(
				browser
					.locator("[data-agent], .d-card-row")
					.filter({ hasText: "docs-writer" })
					.first(),
			).toBeVisible();
		}
		expect(held).toBeGreaterThan(0);
		open = true;
		gate.resolve();
		await expect(gone).toHaveCount(0);
		await expect(known).toBeVisible();
	});

	test("session messages don't wait for subscription round trip @real", async ({
		browser,
		request,
		services,
	}) => {
		const ids = await realAgents(request, services.real.controlUrl);
		const subReady = browser.waitForRequest((r) =>
			r.url.includes("/api/v1/subscriptions/"),
		);
		await browser.goto("/");
		await expect(browser.locator(".d-card-row").first()).toBeVisible();
		await subReady;
		let held = 0;
		await browser.route("**/api/v1/subscriptions/*", async (route) => {
			held++;
			await new Promise((ok) => setTimeout(ok, 3000));
			await route.continue().catch(() => {});
		});
		const pages: string[] = [];
		await browser.route("**/transcript*", async (route) => {
			pages.push(route.request.url);
			await route.continue();
		});
		const start = Date.now();
		await browser.goto(`/#/a/${encodeURIComponent(ids.fixer)}`);
		await expect(
			browser.locator(".ds-turn--assistant").filter({ hasText: /\w/ }).first(),
		).toBeVisible({ timeout: 2500 });
		expect(Date.now() - start).toBeLessThan(2500);
		await expect.poll(() => held).toBeGreaterThan(0);
		expect(pages[0]).toContain("stream=");
	});
});
