import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { PulsarClient } from "../../../src/sdk.ts";
import { expect, proveInSheet, test, withPasskey } from "../fixtures.ts";
import { allow409 } from "../helpers.ts";

const PORT = Number(process.env.PULSAR_REAL_PORT ?? 47392);
const LOCAL = `http://localhost:${PORT}`;
const BASE = `http://127.0.0.1:${PORT}`;
const CONTROL = `http://127.0.0.1:${Number(process.env.PULSAR_REAL_CONTROL_PORT ?? PORT + 1)}`;
const H = { "X-Pulsar": "1" };

interface RealAgents {
	fixer: string;
	reviewer: string;
	differ: string;
	differCwd: string;
	socketPath: string;
}

async function realAgents(request: APIRequestContext): Promise<RealAgents> {
	const res = await request.get(`${CONTROL}/agents`);
	expect(res.ok()).toBe(true);
	return (await res.json()) as RealAgents;
}

async function passkey(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
) {
	await page.goto(`${LOCAL}/`);
	await withPasskey(page, request, context, { mock: false });
}

test.describe("real daemon platform features @real", () => {
	test("Rooms + pinned brief and Flight Deck Task Lanes persist in SQLite across reload @real", async ({
		page,
		request,
		context,
	}) => {
		await passkey(page, request, context);

		// 1. Rooms UI: create room, post pinned brief, reload and confirm persistence
		await page.goto(`${LOCAL}/#/rooms`);
		const roomsMain = page.getByRole("main", {
			name: "Rooms and Swarm Boards",
		});
		await expect(
			roomsMain.getByRole("heading", { name: "Rooms & Swarm Boards" }),
		).toBeVisible();

		await roomsMain.getByRole("button", { name: "New Room" }).first().click();
		const roomDlg = page.getByRole("dialog", {
			name: "New Room or Swarm Board",
		});
		await expect(roomDlg).toBeVisible();
		await roomDlg.getByLabel("Title").fill("Real SQLite Swarm");
		await roomDlg.getByLabel("Slug").fill("real-sqlite-swarm");
		await roomDlg
			.getByLabel("Shared goal (optional)")
			.fill("Persist coordination state in SQLite");
		await roomDlg.getByRole("button", { name: "Create room" }).click();

		await expect(page).toHaveURL(/#\/rooms\/real-sqlite-swarm$/);
		await expect(roomsMain.locator(".rooms-board-head")).toContainText(
			"Real SQLite Swarm",
		);
		await roomsMain
			.getByRole("textbox", { name: "Room message" })
			.fill("@all Verify SQLite durability across reload.");
		await roomsMain.getByRole("checkbox", { name: "Pin as brief" }).check();
		await roomsMain.getByRole("button", { name: "Send", exact: true }).click();
		await expect(roomsMain.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (1)",
		);

		await page.reload();
		await expect(roomsMain.locator(".rooms-board-head")).toContainText(
			"Real SQLite Swarm",
		);
		await expect(roomsMain.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (1)",
		);
		await expect(roomsMain.locator(".rooms-thread")).toContainText(
			"Verify SQLite durability across reload.",
		);

		// 2. Flight Deck UI: create lane, add task, mark done, reload and confirm persistence
		await page.goto(`${LOCAL}/#/flightdeck`);
		const fdMain = page.getByRole("main", { name: "Flight Deck" });
		await expect(fdMain.locator("h1")).toHaveText("Flight Deck");

		await fdMain.getByRole("button", { name: "New lane" }).click();
		await fdMain.getByLabel("Slug").fill("real-lane");
		await fdMain.getByLabel("Title").fill("Real Verification Lane");
		await fdMain.getByLabel("Goal").fill("Verify SQLite lane DAG tasks");
		await fdMain.getByRole("button", { name: "Create lane" }).click();
		await proveInSheet(page);
		await expect(fdMain.locator('[data-lane-slug="real-lane"]')).toBeVisible();

		await fdMain.getByRole("button", { name: "Add task" }).click();
		await fdMain.getByLabel("Task title").fill("Check SQLite WAL persistence");
		await fdMain.getByLabel(/Owned files/).fill("src/store.ts");
		await fdMain.getByRole("button", { name: "Save task" }).click();

		const taskCard = fdMain
			.locator(".fd-task")
			.filter({ hasText: "Check SQLite WAL persistence" });
		await expect(taskCard).toBeVisible();
		await taskCard.getByRole("button", { name: "Done" }).click();
		await expect(taskCard).toContainText("done");

		await page.reload();
		await fdMain.locator('[data-lane-slug="real-lane"]').click();
		const reloadedTask = fdMain
			.locator(".fd-task")
			.filter({ hasText: "Check SQLite WAL persistence" });
		await expect(reloadedTask).toBeVisible();
		await expect(reloadedTask).toContainText("done");

		// 3. Schedule create & persistence in SQLite
		await fdMain.getByRole("tab", { name: /^Schedules/ }).click();
		await fdMain.getByRole("button", { name: "New schedule" }).click();
		await fdMain.getByLabel("Name").fill("Real daemon heartbeat");
		await fdMain.getByLabel("Target address").fill("lane:real-lane");
		await fdMain.getByLabel("Prompt").fill("Check SQLite schedule");
		await fdMain.getByRole("button", { name: "Save schedule" }).click();
		await proveInSheet(page);
		await expect(fdMain).toContainText("Real daemon heartbeat");

		await page.reload();
		await fdMain.getByRole("tab", { name: /^Schedules/ }).click();
		await expect(fdMain).toContainText("Real daemon heartbeat");
	});

	test("HITL choices + sandboxed visual preview and Command Guardrails round-trip against real SQLite @real", async ({
		page,
		request,
		context,
	}) => {
		const { fixer } = await realAgents(request);
		const choicesRes = await request.post(`${CONTROL}/hitl`, {
			data: {
				agentId: fixer,
				kind: "choices",
				title: "Pick storage engine",
				body: "Choose durable backing store",
				options: [
					{ id: "sqlite", label: "SQLite WAL", recommended: true },
					{ id: "pg", label: "PostgreSQL" },
				],
			},
		});
		expect(choicesRes.ok()).toBe(true);
		const choicesHitl = (await choicesRes.json()) as { id: string };

		await passkey(page, request, context);
		await page.goto(`${LOCAL}/#/a/${encodeURIComponent(fixer)}`);

		// Answer choices card (with Prove Human)
		const choicesCard = page.locator(`[data-hitl-id="${choicesHitl.id}"]`);
		await expect(choicesCard).toBeVisible();
		await choicesCard.getByRole("button", { name: /SQLite WAL/ }).click();
		await choicesCard.getByLabel("Custom reply note").fill("Verified @real");
		await choicesCard.getByRole("button", { name: "Send answer" }).click();
		await proveInSheet(page);
		await expect(choicesCard).toHaveCount(0);

		// Send visual HITL after choices is answered and verify live SSE arrival
		const visualRes = await request.post(`${CONTROL}/hitl`, {
			data: {
				agentId: fixer,
				kind: "visual",
				title: "Review DAG layout",
				body: "Verify sandboxed visual frame",
				format: "html",
				content:
					"<!doctype html><html><body><h2>Real DAG Visual</h2></body></html>",
			},
		});
		expect(visualRes.ok()).toBe(true);
		const visualHitl = (await visualRes.json()) as { id: string };

		// Answer sandboxed visual card
		const visualCard = page.locator(`[data-hitl-id="${visualHitl.id}"]`);
		await expect(visualCard).toBeVisible();
		const frame = visualCard.locator('iframe[sandbox="allow-scripts"]');
		await expect(frame).toBeVisible();
		await expect(
			frame.contentFrame().getByText("Real DAG Visual"),
		).toBeVisible();
		await visualCard.getByLabel("Feedback on visual").fill("Looks crisp");
		await visualCard.getByRole("button", { name: "Approve" }).click();
		await expect(visualCard).toHaveCount(0);

		const listRes = await request.get(`${LOCAL}/api/v1/hitl`, { headers: H });
		expect(listRes.ok()).toBe(true);
		const hitlItems = (
			(await listRes.json()) as {
				items: Array<{ id: string; status: string; answer?: unknown }>;
			}
		).items;
		expect(hitlItems.find((x) => x.id === choicesHitl.id)).toMatchObject({
			status: "answered",
			answer: { choiceIds: ["sqlite"], text: "Verified @real" },
		});
		expect(hitlItems.find((x) => x.id === visualHitl.id)).toMatchObject({
			status: "answered",
			answer: { text: "Looks crisp" },
		});

		// Command Guardrails in Settings -> Integrations
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Integrations" })
			.click();
		const gr = page.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		await expect(gr).toBeVisible();
		await gr.getByLabel("Guardrail pattern").fill("rm -rf /tmp/prod");
		await gr.getByLabel("Guardrail match").selectOption("contains");
		await gr.getByLabel("Guardrail action").selectOption("deny");
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await expect(gr).toContainText("rm -rf /tmp/prod");

		const grRes1 = await request.get(`${LOCAL}/api/v1/settings/guardrails`, {
			headers: H,
		});
		expect(grRes1.ok()).toBe(true);
		expect(
			(
				(await grRes1.json()) as { rules: Array<{ pattern: string }> }
			).rules.some((r) => r.pattern === "rm -rf /tmp/prod"),
		).toBe(true);

		await gr
			.getByRole("button", { name: "Delete rule rm -rf /tmp/prod" })
			.click();
		await expect(gr).not.toContainText("rm -rf /tmp/prod");
	});

	test("Safe prompt deep link, In-App File Editor + 409 conflict, and PulsarClient SDK @real", async ({
		page,
		request,
		context,
		errors,
	}) => {
		const { differ, differCwd, socketPath } = await realAgents(request);

		// 1. Safe prompt deep link prefills without auto-send
		let autoSendCount = 0;
		page.on("request", (req) => {
			if (req.method() === "POST" && req.url().includes("/api/v1/send")) {
				autoSendCount++;
			}
		});
		const deepPrompt = "Review lock ordering without auto-sending";
		await page.goto(
			`${LOCAL}/?prompt=${encodeURIComponent(deepPrompt)}&agent=${encodeURIComponent(differ)}`,
		);
		const banner = page.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		await expect(page.locator(".composer-input")).toHaveValue(deepPrompt);
		expect(page.url()).not.toContain("prompt=");
		expect(autoSendCount).toBe(0);
		await banner.getByRole("button", { name: "Clear" }).click();

		// 2. In-app file editor writes to disk and enforces 409 conflict guard
		await withPasskey(page, request, context, { mock: false });
		await page.goto(
			`${LOCAL}/#/file/${encodeURIComponent(differ)}?path=NOTES.md`,
		);
		const filesMain = page.getByRole("main", { name: "Files" });
		await expect(filesMain.getByRole("button", { name: "Edit" })).toBeVisible();
		await filesMain.getByRole("button", { name: "Edit" }).click();
		const editor = filesMain.getByRole("textbox", { name: "Edit NOTES.md" });
		await editor.fill("- edited in real E2E\n");
		await filesMain.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(filesMain.locator(".ds-code")).toContainText(
			"- edited in real E2E",
		);
		expect(readFileSync(join(differCwd, "NOTES.md"), "utf8")).toContain(
			"- edited in real E2E",
		);

		// External write on disk -> 409 conflict guard
		const extRes = await request.post(
			`${CONTROL}/edit?path=NOTES.md&text=${encodeURIComponent("- external change")}`,
		);
		expect(extRes.ok()).toBe(true);
		await filesMain.getByRole("button", { name: "Edit" }).click();
		await editor.fill("- overwrite from web\n");
		await filesMain.getByRole("button", { name: "Save" }).click();
		await expect(
			filesMain.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		await expect(
			filesMain.getByRole("button", { name: "Overwrite anyway" }),
		).toBeVisible();
		allow409(errors);
		await filesMain.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(filesMain.locator(".ds-code")).toContainText(
			"- overwrite from web",
		);
		expect(readFileSync(join(differCwd, "NOTES.md"), "utf8")).toContain(
			"- overwrite from web",
		);

		// 3. PulsarClient SDK over HTTP + SSE + Unix socket RPC
		const httpClient = new PulsarClient({ baseUrl: BASE });
		const rpcClient = new PulsarClient({ socketPath, autoStart: false });
		try {
			const seenEvents: Array<{ event: string; data: unknown }> = [];
			const unsub = await httpClient.subscribe((ev) => seenEvents.push(ev));

			const rpcAgents = await rpcClient.listAgents();
			expect(Array.isArray(rpcAgents)).toBe(true);
			const httpAgents = (await httpClient.listAgents()) as {
				items: Array<{ id: string }>;
			};
			expect(httpAgents.items.some((a) => a.id === differ)).toBe(true);

			await httpClient.createRoom({
				slug: "sdk-live-room",
				title: "SDK Live Room",
				goal: "Verify live SDK room + SSE + RPC",
			});
			await httpClient.postRoom("sdk-live-room", {
				body: "Hello from PulsarClient SDK",
				pinned: true,
			});
			const room = await rpcClient.getRoom("sdk-live-room");
			expect(room.room.slug).toBe("sdk-live-room");
			expect(room.messages.some((m) => m.pinned)).toBe(true);

			await rpcClient.createLane({
				slug: "sdk-live-lane",
				title: "SDK Lane",
				goal: "Verify RPC lane creation",
			});
			await rpcClient.addLaneTasks("sdk-live-lane", [
				{ id: "sdk_t1", title: "SDK task one" },
			]);
			const lane = await httpClient.getLane("sdk-live-lane");
			expect(lane.tasks.some((t) => t.id === "sdk_t1")).toBe(true);

			await expect
				.poll(() =>
					seenEvents.some((e) => e.event === "room" || e.event === "lane"),
				)
				.toBe(true);
			unsub();
		} finally {
			await Promise.all([httpClient.close(), rpcClient.close()]);
		}
	});
});
