import type { Page } from "@playwright/test";
import { expect, proveInSheet, test, withPasskey } from "../fixtures.ts";
import { apiGet, H } from "../helpers.ts";
import {
	openRealHome,
	REAL_CONTROL,
	REAL_LOCAL,
	realAgents,
	realPasskey,
} from "./helpers.ts";

test.describe("real daemon @real", () => {
	test("phone YOLO answers pending and new extension approvals until disabled @real", async ({
		page,
		request,
		context,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const { reviewer } = await realAgents(request);
		await realPasskey(page, request, context);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
		const ask = () =>
			request.post(`${REAL_CONTROL}/reviewer-approval`).then((r) => r.json());
		const first = ask();
		const once = page
			.getByRole("button", { name: /^Allow once/i })
			.filter({ visible: true })
			.first();
		await expect(once).toBeVisible();
		const chip = page
			.getByTestId("mode-chip")
			.filter({ visible: true })
			.first();
		await chip.click();
		await page.getByRole("button", { name: "Turn on YOLO" }).click();
		await proveInSheet(page);
		await expect(chip).toHaveAttribute("data-yolo", "true");
		expect(await first).toMatchObject({ result: { decision: "allow-once" } });
		expect(await ask()).toMatchObject({ result: { decision: "allow-once" } });
		await chip.click();
		await page.getByRole("button", { name: "Turn off YOLO" }).click();
		await expect(chip).not.toHaveAttribute("data-yolo", "true");
		const manual = ask();
		await once.click();
		expect(await manual).toMatchObject({ result: { decision: "allow-once" } });
	});

	test("share live session and open shared conversation @real", async ({
		page,
		request,
		context,
	}) => {
		const { reviewer, teammatePort } = await realAgents(request);
		await realPasskey(page, request, context);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
		const getSharing = () =>
			apiGet<Record<string, unknown>>(
				request,
				`${REAL_LOCAL}/api/v1/agents/${encodeURIComponent(reviewer)}/sharing`,
			);
		await page
			.getByRole("button", { name: "Share session", exact: true })
			.click();
		await page
			.getByRole("alertdialog")
			.getByRole("button", { name: "Share session", exact: true })
			.click();
		await proveInSheet(page);
		await expect.poll(getSharing).toMatchObject({ shared: true });

		const [home, peer] = [
			`http://localhost:${teammatePort}`,
			await context.newPage(),
		];
		await peer.goto(home);
		await withPasskey(peer, request, context, { mock: false });
		expect(
			(
				await apiGet<{ items: { name: string }[] }>(
					request,
					`${home}/api/v1/agents`,
				)
			).items.map((i) => i.name),
		).toEqual(["reviewer"]);
		await peer.goto(`${home}/#/a/${encodeURIComponent(reviewer)}`);
		await peer
			.getByRole("button", { name: "Verify to read conversation" })
			.click();
		await proveInSheet(peer);
		const draft = peer
			.locator(".composer-input")
			.filter({ visible: true })
			.first();
		await draft.fill("team browser message");
		const sent = peer.waitForResponse(
			(r) =>
				r.url().endsWith("/send") && r.request().method() === "POST" && r.ok(),
		);
		await draft.press("ControlOrMeta+Enter");
		expect((await sent).ok()).toBe(true);
		const answer = request.post(`${REAL_CONTROL}/reviewer-approval`);
		await peer
			.getByRole("button", { name: /^Allow once/ })
			.filter({ visible: true })
			.first()
			.click();
		expect((await answer).ok()).toBe(true);
		await peer.close();

		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
		await page.getByRole("button", { name: /^Shared \(/ }).click();
		await page
			.getByRole("button", { name: "Stop sharing", exact: true })
			.click();
		if (
			await page.getByRole("dialog", { name: "Confirm it's you" }).isVisible()
		)
			await proveInSheet(page);
		await expect.poll(getSharing).toMatchObject({ shared: false });
	});

	test("tree, media PDF/screenshot, live stream, subagents, and worktree changes @real", async ({
		page,
		request,
	}) => {
		test.slow();
		const { fixer, differ } = await realAgents(request);
		const h = await openRealHome(page, request);
		await expect(page.locator(`[data-node="m:${h.machineId}"]`)).toContainText(
			"studio",
		);
		await page.locator(`[data-node="m:${h.machineId}/p:demo"] .chev`).click();
		await expect(
			page.locator(".tree [data-agent]", { hasText: "fixer" }),
		).toBeVisible();
		await page.goto("/#/needs");
		await expect(
			page.locator(".needs-list").getByRole("button", {
				name: /^docs-writer, Answer, studio, Which README section should the lock note go in\?/,
			}),
		).toBeVisible();

		await page.goto(`/#/a/${encodeURIComponent(fixer)}`);
		await expect(page.locator(".session-header h1")).toHaveText("fixer");
		await expect(page.locator(".transcript")).toContainText(
			"Fix the token refresh race",
		);
		expect((await request.post(`${REAL_CONTROL}/append-media`)).ok()).toBe(
			true,
		);
		const doc = page.locator(".ds-doc", { hasText: "refresh-flow.pdf" });
		await expect(doc).toContainText("PDF · 2 pages", { timeout: 10_000 });
		await expect(
			page.locator(".tool-images img.transcript-image").last(),
		).toHaveAttribute("src", /^blob:/);
		await doc.click();
		await expect(page.locator('.ds-pdf iframe[src^="blob:"]')).toBeVisible();
		await page.keyboard.press("Escape");

		const marker = `live line ${Date.now()}`;
		expect(
			(
				await request.post(
					`${REAL_CONTROL}/append?text=${encodeURIComponent(marker)}`,
				)
			).ok(),
		).toBe(true);
		await expect(page.locator(".transcript")).toContainText(marker, {
			timeout: 10_000,
		});

		const sub = `${fixer}/sub:a0demo0subagent`;
		const subList = (await (
			await request.get(
				`/api/v1/agents/${encodeURIComponent(fixer)}/subagents`,
				{ headers: H },
			)
		).json()) as { items: { id: string; name: string; state: string }[] };
		expect(subList.items).toMatchObject([
			{ id: sub, name: "Find refresh callers", state: "done" },
		]);
		await page.evaluate(() =>
			localStorage.setItem("pulsar.showFinishedSubagents", "1"),
		);
		await page.goto("/");
		await page.reload();
		await expect(page.locator(`[data-node="m:${h.machineId}"]`)).toBeVisible();
		const demo = page.locator(`[data-node="m:${h.machineId}/p:demo"]`);
		if ((await demo.getAttribute("aria-expanded")) !== "true")
			await demo.locator(".chev").click();
		await page.locator(`[data-subs="${fixer}"]`).click();
		await page
			.locator(".tree [data-subagent]", { hasText: "Find refresh callers" })
			.click();
		const view = page.locator(`[data-subagent-page="${sub}"]`);
		await expect(view).toContainText("Found 3 callers of refresh().");
		const sent = page.waitForResponse(
			(r) =>
				r.url().endsWith("/api/v1/send") && r.request().method() === "POST",
		);
		await view.locator(".composer-input").fill("which caller is hot?");
		await page.keyboard.press("ControlOrMeta+Enter");
		const prove = page.getByRole("dialog", { name: "Confirm it's you" });
		if (await prove.isVisible().catch(() => false))
			await prove.getByRole("button", { name: "Send without proving" }).click();
		expect(
			(
				(await (await sent).json()) as { receipts: { agentId: string }[] }
			).receipts.map((r) => r.agentId),
		).toEqual([fixer]);

		await page.goto(`/#/a/${encodeURIComponent(differ)}`);
		await page.getByRole("button", { name: /^Changes/ }).click();
		const panel = page.getByRole("complementary", { name: "Changes" });
		await expect(panel.locator(".cv-branch")).toContainText("fix-lock");
		await panel.locator(".cv-file", { hasText: "lock.ts" }).click();
		await expect(panel.locator(".ds-diff-row.add")).toContainText(
			"export const locked = true;",
		);
		const editMark = `edited ${Date.now()}`;
		expect(
			(
				await request.post(
					`${REAL_CONTROL}/edit?path=${encodeURIComponent("src/lock.ts")}&text=${encodeURIComponent(editMark)}`,
				)
			).ok(),
		).toBe(true);
		await expect(panel.locator(".ds-diff-row.add").last()).toContainText(
			editMark,
			{ timeout: 10_000 },
		);
		expect(
			(
				await request.get(
					`/api/v1/agents/${encodeURIComponent(differ)}/changes/file?path=${encodeURIComponent("../state/pulsar.db")}`,
					{ headers: H },
				)
			).status(),
		).toBe(404);
	});

	test("receipts, queue promote, retry dedup, proven framing, stop, and broadcast @real", async ({
		page,
		request,
		context,
		errors,
	}) => {
		test.slow();
		const { reviewer, fixer } = await realAgents(request);
		await openRealHome(page, request);
		await page.goto(`/#/a/${encodeURIComponent(reviewer)}`);
		const text = `check the lock ${Date.now()}`;
		await chooseDelivery(page, "Send now");
		await page.locator(".composer-input").fill(text);
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(page.locator(".receipt-line")).toContainText(
			`reviewer got: ${text}`,
			{ timeout: 10_000 },
		);

		const qBody = `promote once ${Date.now()}`;
		await chooseDelivery(page, "Next turn");
		await page.locator(".composer-input").fill(qBody);
		await page.keyboard.press("ControlOrMeta+Enter");
		const strip = page.getByTestId("queue-strip");
		await expect(strip).toContainText(qBody);
		await strip.getByRole("button", { name: /^Send now/ }).click();
		await expect
			.poll(
				async () =>
					(
						(await (
							await request.get(
								`${REAL_CONTROL}/pushes?body=${encodeURIComponent(qBody)}`,
							)
						).json()) as { count: number }
					).count,
			)
			.toBe(1);

		const seen: { clientId?: string; id?: string }[] = [];
		await page.route("**/api/v1/send", async (route) => {
			const req = route.request().postDataJSON() as { clientId?: string };
			const res = await route.fetch();
			seen.push({
				clientId: req.clientId,
				id: ((await res.json()) as { message?: { id: string } }).message?.id,
			});
			if (seen.length === 1) await route.abort("failed");
			else await route.fulfill({ response: res });
		});
		await chooseDelivery(page, "Send now");
		await page.locator(".composer-input").fill(`send this once ${Date.now()}`);
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect.poll(() => seen.length).toBe(1);
		await page.getByRole("button", { name: "Retry" }).last().click();
		await expect.poll(() => seen.length).toBe(2);
		expect(seen[1]).toEqual(seen[0]);
		await page.unroute("**/api/v1/send");
		for (let i = errors.length - 1; i >= 0; i--)
			if (/net::ERR_FAILED/.test(errors[i]!)) errors.splice(i, 1);

		await realPasskey(page, request, context);
		await openRealHome(page, request, REAL_LOCAL);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
		const nav = page
			.getByRole("button", { name: /^Confirm it's you: / })
			.first();
		if (/Not confirmed/.test((await nav.getAttribute("aria-label")) ?? "")) {
			await nav.click();
			const sheet = page.getByRole("dialog", { name: "Confirm it's you" });
			await sheet.getByRole("button", { name: /^Prove with/ }).click();
			await sheet.getByRole("button", { name: "Close" }).click();
		}
		const body = `tighten the refresh lock ${Date.now()}`;
		await chooseDelivery(page, "Send now");
		await page.locator(".composer-input").fill(body);
		const sent = page.waitForResponse(
			(r) =>
				r.url().endsWith("/api/v1/send") && r.request().method() === "POST",
		);
		await page.keyboard.press("ControlOrMeta+Enter");
		const id = ((await (await sent).json()) as { message: { id: string } })
			.message.id;
		let wire = "";
		await expect
			.poll(async () => {
				const r = await request.get(`${REAL_CONTROL}/push?id=${id}`);
				wire = r.ok() ? ((await r.json()) as { text: string }).text : "";
				return wire;
			})
			.not.toBe("");
		expect(wire).toMatch(
			new RegExp(
				`^\\[human operator - [^\\]\\n]+\\] ${body}\n— via Pulsar from \\S+ · (waiting for your reply|reply): respond ${id}$`,
			),
		);
		await request.post(`${REAL_CONTROL}/push?id=${id}`);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(fixer)}`);
		await expect(
			page.locator(`[data-pulsar-id="${id}"] .ds-bubble`),
		).toHaveText(body, { timeout: 15_000 });

		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
		await page.keyboard.press("ControlOrMeta+.");
		await page
			.getByRole("alertdialog", { name: "Confirm stop" })
			.getByRole("button", { name: "Stop this turn" })
			.click();
		await expect(page.locator(".toast")).toHaveText("Stopped reviewer's turn");

		await page.goto(`/#/broadcast?s=${encodeURIComponent("project=api")}`);
		await expect(page.getByTestId("match-count")).toHaveText(
			"3 agents on 1 machine",
		);
		await page.getByLabel("Message to agents").fill("api freeze in 10 min");
		await page.getByRole("button", { name: /^Send to 3/ }).click();
		await page.getByRole("button", { name: "Confirm send to 3" }).click();
		await expect(page.locator(".receipt-summary")).toContainText(
			/handed over|waiting|delivered/i,
			{ timeout: 8000 },
		);
	});
});

/** Picks a delivery mode and waits for the menu to close, so focus is back before typing. */
async function chooseDelivery(page: Page, name: string) {
	const chip = page.getByRole("button", { name: /^Delivery: / });
	await chip.click();
	await page.getByRole("menuitemradio", { name }).click();
	await expect(page.getByRole("menu", { name: /^Delivery/ })).toHaveCount(0);
	await expect(chip).toBeFocused();
}
