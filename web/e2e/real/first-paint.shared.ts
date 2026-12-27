import type { APIRequestContext, Page, Route } from "@playwright/test";
import { expect } from "../fixtures.ts";
import { realAgents, realHello } from "./helpers.ts";

export async function revisitPaintsFromSnapshot(
	page: Page,
	request: APIRequestContext,
	{ phone = false }: { phone?: boolean } = {},
) {
	const h = await realHello(request);
	// The desktop sidebar paints the saved tree, the phone's wall the saved agents.
	const known = phone
		? page.locator(
				`[data-testid="wall-tile"][data-agent="${(await realAgents(request)).fixer}"]`,
			)
		: page.locator(`[data-node="m:${h.machineId}"]`);
	const gone = phone
		? page.getByTestId("wall-tile").filter({ hasText: "gone-agent" })
		: page.locator('[data-node="m:gone"]');
	await page.goto("/");
	await expect(known).toBeVisible();
	await expect
		.poll(() => page.evaluate(() => localStorage.getItem("pulsar.snapshot")))
		.not.toBeNull();
	const asked = await page.evaluate(() => {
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
		return s.attention as { agent: { name: string } }[];
	});
	expect(asked.map((a) => a.agent.name)).toContain("docs-writer");
	// The saved tree and agents reads (IndexedDB, src/data/saved.ts) also paint
	// before the network and replace the snapshot's rows, so mark the one that
	// this layout shows too.
	await expect
		.poll(() =>
			page.evaluate(phone ? addGoneToSavedAgents : addGoneToSavedTree),
		)
		.toBe(true);

	const held: Route[] = [];
	let open = false;
	await page.route("**/api/v1/**", (route) =>
		open ? route.continue() : held.push(route),
	);
	await page.reload();
	await expect(known).toBeVisible();
	await expect(gone).toBeVisible();
	if (phone) {
		const n = asked.length;
		await expect(page.getByTestId("tab-needs")).toHaveAttribute(
			"aria-label",
			`Inbox, ${n}`,
		);
	} else {
		await expect(
			page
				.locator("[data-agent], .d-card-row")
				.filter({ hasText: "docs-writer" })
				.first(),
		).toBeVisible();
	}
	expect(held.length).toBeGreaterThan(0);
	open = true;
	for (const r of held.splice(0)) await r.continue().catch(() => {});
	await expect(gone).toHaveCount(0);
	await expect(known).toBeVisible();
}

/** Adds `gone-agent` to the saved agents read of the wall; false until it is saved. */
async function addGoneToSavedAgents(): Promise<boolean> {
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
	const key = keys.find((k) =>
		String(k).startsWith('["agents","*","attention",100'),
	);
	if (key === undefined) return false;
	const row = await new Promise<{
		data: { pages: { items: { id: string }[] }[] };
	}>((ok) => {
		const r = table.get(key);
		r.onsuccess = () => ok(r.result);
	});
	const items = row.data.pages[0]!.items;
	if (!items.some((a) => a.id === "gone"))
		items.push({ ...items[0], id: "gone", name: "gone-agent" } as {
			id: string;
		});
	await new Promise((ok) => {
		table.put(row, key).onsuccess = ok;
	});
	return true;
}

/** Adds the `m:gone` machine to the saved root tree read; false until it is saved. */
async function addGoneToSavedTree(): Promise<boolean> {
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
	const key = keys.find((k) => String(k).startsWith('["tree",'));
	if (key === undefined) return false;
	const row = await new Promise<{
		data: { items: { id: string }[]; total: number };
	}>((ok) => {
		const r = table.get(key);
		r.onsuccess = () => ok(r.result);
	});
	const items = row.data.items;
	if (!items.some((n) => n.id === "m:gone"))
		items.push({
			...items[0],
			id: "m:gone",
			label: "gone-machine",
			machineId: "gone",
		} as { id: string });
	row.data.total = items.length;
	await new Promise((ok) => {
		table.put(row, key).onsuccess = ok;
	});
	return true;
}
