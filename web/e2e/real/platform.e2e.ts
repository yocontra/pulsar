import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PulsarClient } from "../../../src/sdk.ts";
import { expect, proveInSheet, test } from "../fixtures.ts";
import { apiGet } from "../helpers.ts";
import {
	REAL_CONTROL,
	REAL_LOCAL,
	REAL_PORT,
	realAgents,
	realPasskey,
} from "./helpers.ts";

const BASE = `http://127.0.0.1:${REAL_PORT}`;

test.describe("real daemon platform features @real", () => {
	test("Groups, pinned briefs and task lists persist in SQLite across reload @real", async ({
		page,
		request,
		context,
	}) => {
		await realPasskey(page, request, context);
		await page.goto(`${REAL_LOCAL}/#/rooms`);
		const rooms = page.getByRole("main", { name: "Groups" });
		await rooms.getByRole("button", { name: "New group" }).first().click();
		const roomDlg = page.getByRole("dialog", {
			name: "New group",
		});
		await roomDlg.getByLabel("Title").fill("Real SQLite Swarm");
		await roomDlg.getByRole("button", { name: "Create group" }).click();
		await expect(page).toHaveURL(/#\/rooms\/real-sqlite-swarm$/);
		await rooms
			.getByRole("textbox", { name: "Group message" })
			.fill("@all Verify SQLite durability.");
		await rooms.getByRole("checkbox", { name: "Pin as brief" }).check();
		await rooms.getByRole("button", { name: "Send", exact: true }).click();
		await expect(rooms.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (1)",
		);
		await page.reload();
		await expect(rooms.locator(".rooms-pinned-strip")).toContainText(
			"Pinned briefs (1)",
		);
		await expect(rooms.locator(".rooms-thread")).toContainText(
			"Verify SQLite durability.",
		);

		await rooms.getByRole("button", { name: "Tasks", exact: true }).click();
		await page.getByLabel("First task").fill("Verify linked group");
		await page.getByRole("button", { name: "Add task", exact: true }).click();
		await proveInSheet(page);
		await expect(
			page.locator(".fd-task").filter({ hasText: "Verify linked group" }),
		).toBeVisible();
		await page.reload();
		await expect(
			page.locator(".fd-task").filter({ hasText: "Verify linked group" }),
		).toBeVisible();
		await page.goto(`${REAL_LOCAL}/#/flightdeck`);
		const fd = page.getByRole("main", { name: "Tasks" });
		await fd.getByRole("button", { name: "New list" }).click();
		await fd.getByLabel("Title").fill("Real lane");
		await fd.getByRole("button", { name: "Create list" }).click();
		await proveInSheet(page);
		await expect(fd.locator('[data-lane-slug="real-lane"]')).toBeVisible();
		await fd.getByRole("button", { name: "Add task" }).click();
		await fd.getByLabel("Task title").fill("Check SQLite WAL persistence");
		await fd.getByRole("button", { name: "Save task" }).click();
		const task = fd
			.locator(".fd-task")
			.filter({ hasText: "Check SQLite WAL persistence" });
		await task.getByRole("button", { name: "Done" }).click();
		await expect(task).toHaveAttribute("data-state", "done");
		await page.reload();
		await fd.locator('[data-lane-slug="real-lane"]').click();
		await expect(
			fd
				.locator(".fd-task")
				.filter({ hasText: "Check SQLite WAL persistence" }),
		).toHaveAttribute("data-state", "done");
	});

	test("HITL choices and Command Guardrails round-trip against real SQLite @real", async ({
		page,
		request,
		context,
	}) => {
		const { fixer } = await realAgents(request);
		const res = await request.post(`${REAL_CONTROL}/hitl`, {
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
		expect(res.ok()).toBe(true);
		const choicesId = ((await res.json()) as { id: string }).id;
		await realPasskey(page, request, context);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(fixer)}`);
		const choicesCard = page.locator(`[data-hitl-id="${choicesId}"]`);
		await choicesCard.getByRole("button", { name: /SQLite WAL/ }).click();
		await choicesCard.getByLabel("Custom reply note").fill("Verified @real");
		await choicesCard.getByRole("button", { name: "Send answer" }).click();
		await proveInSheet(page);
		await expect(choicesCard).toHaveCount(0);
		const { items } = await apiGet<{
			items: Array<{ id: string; status: string; answer?: unknown }>;
		}>(request, `${REAL_LOCAL}/api/v1/hitl`);
		expect(items.find((x) => x.id === choicesId)).toMatchObject({
			status: "answered",
			answer: { choiceIds: ["sqlite"], text: "Verified @real" },
		});

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Agent control" })
			.click();
		const gr = page.getByTestId("guardrails-section");
		await gr.scrollIntoViewIfNeeded();
		await gr.getByLabel("Guardrail pattern").fill("rm -rf /tmp/prod");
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
		await page.getByRole("button", { name: "Delete guardrail" }).click();
		await expect(gr).not.toContainText("rm -rf /tmp/prod");
	});

	test("In-App File Editor writes disk and PulsarClient SDK works over HTTP & RPC @real", async ({
		page,
		request,
		context,
	}) => {
		const { differ, differCwd, socketPath } = await realAgents(request);
		await realPasskey(page, request, context);
		await page.goto(
			`${REAL_LOCAL}/#/file/${encodeURIComponent(differ)}?path=NOTES.md`,
		);
		const files = page.getByRole("main", { name: "Files" });
		await files.getByRole("button", { name: "Edit" }).click();
		await files
			.getByRole("textbox", { name: "Edit NOTES.md" })
			.fill("- edited in real E2E\n");
		await files.getByRole("button", { name: "Save" }).click();
		await proveInSheet(page);
		await expect(files.locator(".ds-code")).toContainText(
			"- edited in real E2E",
		);
		expect(readFileSync(join(differCwd, "NOTES.md"), "utf8")).toContain(
			"- edited in real E2E",
		);

		const [httpClient, rpcClient] = [
			new PulsarClient({ baseUrl: BASE }),
			new PulsarClient({ socketPath, autoStart: false }),
		];
		try {
			const seenEvents: Array<{ event: string }> = [];
			const unsub = await httpClient.subscribe((ev) => seenEvents.push(ev));
			expect(Array.isArray(await rpcClient.listAgents())).toBe(true);
			await httpClient.createRoom({
				slug: "sdk-live-room",
				title: "SDK Live Room",
				goal: "Verify SDK",
			});
			await httpClient.postRoom("sdk-live-room", {
				body: "Hello from PulsarClient SDK",
				pinned: true,
			});
			expect(
				(await rpcClient.getRoom("sdk-live-room")).messages.some(
					(m) => m.pinned,
				),
			).toBe(true);
			await rpcClient.createLane({
				slug: "sdk-live-lane",
				title: "SDK Lane",
				goal: "Verify RPC lane",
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
