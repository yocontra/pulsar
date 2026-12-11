import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PulsarClient } from "../../../src/sdk.ts";
import { expect, proveInSheet, test, withPasskey } from "../fixtures.ts";
import { allow409, apiGet } from "../helpers.ts";
import {
	REAL_CONTROL,
	REAL_LOCAL,
	REAL_PORT,
	realAgents,
	realPasskey,
} from "./helpers.ts";

const BASE = `http://127.0.0.1:${REAL_PORT}`;

test.describe("real daemon platform features @real", () => {
	test("Rooms + pinned brief and Flight Deck Task Lanes persist in SQLite across reload @real", async ({
		page,
		request,
		context,
	}) => {
		await realPasskey(page, request, context);

		await page.goto(`${REAL_LOCAL}/#/rooms`);
		const rooms = page.getByRole("main", { name: "Rooms and Swarm Boards" });
		await expect(
			rooms.getByRole("heading", { name: "Rooms & Swarm Boards" }),
		).toBeVisible();
		await rooms.getByRole("button", { name: "New Room" }).first().click();
		const roomDlg = page.getByRole("dialog", {
			name: "New Room or Swarm Board",
		});
		await roomDlg.getByLabel("Title").fill("Real SQLite Swarm");
		await roomDlg.getByLabel("Slug").fill("real-sqlite-swarm");
		await roomDlg
			.getByLabel("Shared goal (optional)")
			.fill("Persist coordination state in SQLite");
		await roomDlg.getByRole("button", { name: "Create room" }).click();
		await expect(page).toHaveURL(/#\/rooms\/real-sqlite-swarm$/);
		await rooms
			.getByRole("textbox", { name: "Room message" })
			.fill("@all Verify SQLite durability across reload.");
		await rooms.getByRole("checkbox", { name: "Pin as brief" }).check();
		await rooms.getByRole("button", { name: "Send", exact: true }).click();
		await expect(rooms.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (1)",
		);

		await page.reload();
		await expect(rooms.locator(".rooms-board-head")).toContainText(
			"Real SQLite Swarm",
		);
		await expect(rooms.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (1)",
		);
		await expect(rooms.locator(".rooms-thread")).toContainText(
			"Verify SQLite durability across reload.",
		);

		await page.goto(`${REAL_LOCAL}/#/flightdeck`);
		const fd = page.getByRole("main", { name: "Flight Deck" });
		await expect(fd.locator("h1")).toHaveText("Flight Deck");
		await fd.getByRole("button", { name: "New lane" }).click();
		await fd.getByLabel("Slug").fill("real-lane");
		await fd.getByLabel("Title").fill("Real Verification Lane");
		await fd.getByLabel("Goal").fill("Verify SQLite lane DAG tasks");
		await fd.getByRole("button", { name: "Create lane" }).click();
		await proveInSheet(page);
		await expect(fd.locator('[data-lane-slug="real-lane"]')).toBeVisible();

		await fd.getByRole("button", { name: "Add task" }).click();
		await fd.getByLabel("Task title").fill("Check SQLite WAL persistence");
		await fd.getByLabel(/Owned files/).fill("src/store.ts");
		await fd.getByRole("button", { name: "Save task" }).click();
		const task = fd
			.locator(".fd-task")
			.filter({ hasText: "Check SQLite WAL persistence" });
		await task.getByRole("button", { name: "Done" }).click();
		await expect(task).toContainText("done");

		await page.reload();
		await fd.locator('[data-lane-slug="real-lane"]').click();
		await expect(
			fd
				.locator(".fd-task")
				.filter({ hasText: "Check SQLite WAL persistence" }),
		).toContainText("done");

		await fd.getByRole("tab", { name: /^Schedules/ }).click();
		await fd.getByRole("button", { name: "New schedule" }).click();
		await fd.getByLabel("Name").fill("Real daemon heartbeat");
		await fd.getByLabel("Target address").fill("lane:real-lane");
		await fd.getByLabel("Prompt").fill("Check SQLite schedule");
		await fd.getByRole("button", { name: "Save schedule" }).click();
		await proveInSheet(page);
		await expect(fd).toContainText("Real daemon heartbeat");

		await page.reload();
		await fd.getByRole("tab", { name: /^Schedules/ }).click();
		await expect(fd).toContainText("Real daemon heartbeat");
	});

	test("HITL choices + sandboxed visual preview and Command Guardrails round-trip against real SQLite @real", async ({
		page,
		request,
		context,
	}) => {
		const { fixer } = await realAgents(request);
		const postHitl = async (data: object) => {
			const res = await request.post(`${REAL_CONTROL}/hitl`, { data });
			expect(res.ok()).toBe(true);
			return ((await res.json()) as { id: string }).id;
		};
		const choicesId = await postHitl({
			agentId: fixer,
			kind: "choices",
			title: "Pick storage engine",
			body: "Choose durable backing store",
			options: [
				{ id: "sqlite", label: "SQLite WAL", recommended: true },
				{ id: "pg", label: "PostgreSQL" },
			],
		});
		await realPasskey(page, request, context);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(fixer)}`);

		const choicesCard = page.locator(`[data-hitl-id="${choicesId}"]`);
		await choicesCard.getByRole("button", { name: /SQLite WAL/ }).click();
		await choicesCard.getByLabel("Custom reply note").fill("Verified @real");
		await choicesCard.getByRole("button", { name: "Send answer" }).click();
		await proveInSheet(page);
		await expect(choicesCard).toHaveCount(0);

		const visualId = await postHitl({
			agentId: fixer,
			kind: "visual",
			title: "Review DAG layout",
			body: "Verify sandboxed visual frame",
			format: "html",
			content:
				"<!doctype html><html><body><h2>Real DAG Visual</h2></body></html>",
		});
		const visualCard = page.locator(`[data-hitl-id="${visualId}"]`);
		await expect(
			visualCard
				.locator('iframe[sandbox="allow-scripts"]')
				.contentFrame()
				.getByText("Real DAG Visual"),
		).toBeVisible();
		await visualCard.getByLabel("Feedback on visual").fill("Looks crisp");
		await visualCard.getByRole("button", { name: "Approve" }).click();
		await expect(visualCard).toHaveCount(0);

		const { items } = await apiGet<{
			items: Array<{ id: string; status: string; answer?: unknown }>;
		}>(request, `${REAL_LOCAL}/api/v1/hitl`);
		expect(items.find((x) => x.id === choicesId)).toMatchObject({
			status: "answered",
			answer: { choiceIds: ["sqlite"], text: "Verified @real" },
		});
		expect(items.find((x) => x.id === visualId)).toMatchObject({
			status: "answered",
			answer: { text: "Looks crisp" },
		});

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Integrations" })
			.click();
		const gr = page.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		await gr.getByLabel("Guardrail pattern").fill("rm -rf /tmp/prod");
		await gr.getByLabel("Guardrail match").selectOption("contains");
		await gr.getByLabel("Guardrail action").selectOption("deny");
		await gr.getByRole("button", { name: "Add guardrail" }).click();
		await expect(gr).toContainText("rm -rf /tmp/prod");
		const grRes = await apiGet<{ rules: Array<{ pattern: string }> }>(
			request,
			`${REAL_LOCAL}/api/v1/settings/guardrails`,
		);
		expect(grRes.rules.some((r) => r.pattern === "rm -rf /tmp/prod")).toBe(
			true,
		);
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
		let autoSendCount = 0;
		page.on("request", (req) => {
			if (req.method() === "POST" && req.url().includes("/api/v1/send"))
				autoSendCount++;
		});
		const deepPrompt = "Review lock ordering without auto-sending";
		await page.goto(
			`${REAL_LOCAL}/?prompt=${encodeURIComponent(deepPrompt)}&agent=${encodeURIComponent(differ)}`,
		);
		const banner = page.locator("[data-deeplink-banner]");
		await expect(banner).toBeVisible();
		await expect(page.locator(".composer-input")).toHaveValue(deepPrompt);
		expect(page.url()).not.toContain("prompt=");
		expect(autoSendCount).toBe(0);
		await banner.getByRole("button", { name: "Clear" }).click();

		await withPasskey(page, request, context, { mock: false });
		await page.goto(
			`${REAL_LOCAL}/#/file/${encodeURIComponent(differ)}?path=NOTES.md`,
		);
		const files = page.getByRole("main", { name: "Files" });
		await files.getByRole("button", { name: "Edit" }).click();
		const editor = files.getByRole("textbox", { name: "Edit NOTES.md" });
		await editor.fill("- edited in real E2E\n");
		await files.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(files.locator(".ds-code")).toContainText(
			"- edited in real E2E",
		);
		expect(readFileSync(join(differCwd, "NOTES.md"), "utf8")).toContain(
			"- edited in real E2E",
		);

		expect(
			(
				await request.post(
					`${REAL_CONTROL}/edit?path=NOTES.md&text=${encodeURIComponent("- external change")}`,
				)
			).ok(),
		).toBe(true);
		await files.getByRole("button", { name: "Edit" }).click();
		await editor.fill("- overwrite from web\n");
		await files.getByRole("button", { name: "Save" }).click();
		await expect(
			files.getByRole("button", { name: "Reload latest" }),
		).toBeVisible();
		allow409(errors);
		await files.getByRole("button", { name: "Overwrite anyway" }).click();
		await expect(files.locator(".ds-code")).toContainText(
			"- overwrite from web",
		);
		expect(readFileSync(join(differCwd, "NOTES.md"), "utf8")).toContain(
			"- overwrite from web",
		);

		const [httpClient, rpcClient] = [
			new PulsarClient({ baseUrl: BASE }),
			new PulsarClient({ socketPath, autoStart: false }),
		];
		try {
			const seenEvents: Array<{ event: string; data: unknown }> = [];
			const unsub = await httpClient.subscribe((ev) => seenEvents.push(ev));
			expect(Array.isArray(await rpcClient.listAgents())).toBe(true);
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
			expect(
				(await httpClient.getLane("sdk-live-lane")).tasks.some(
					(t) => t.id === "sdk_t1",
				),
			).toBe(true);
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
