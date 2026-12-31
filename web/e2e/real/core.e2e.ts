import type { Browser } from "@e2e-dev/web";
import type { Screen } from "e2e";
import { proveInSheet, withPasskey } from "../fixtures.ts";
import { apiGet, H, isPhone } from "../helpers.ts";
import { allowError, describe, expect, test } from "./fixtures.ts";
import { openRealHome, realAgents, realPasskey } from "./helpers.ts";

describe("real daemon @real", () => {
	test("phone YOLO answers pending and new extension approvals until disabled @real", async ({
		browser,
		screen,
		request,
		services,
	}) => {
		const { url, controlUrl } = services.real;
		await browser.setViewport({ width: 390, height: 844 });
		const { reviewer } = await realAgents(request, controlUrl);
		await realPasskey(browser, request, url);
		const local = url.replace("127.0.0.1", "localhost");
		await browser.goto(`${local}/#/a/${encodeURIComponent(reviewer)}`);
		const ask = () =>
			request.post(`${controlUrl}/reviewer-approval`).then((r) => r.json());
		const first = ask();
		const once = screen
			.getByRole("button", { name: /^Allow once/i, visible: true })
			.first();
		await expect(once).toBeVisible();
		const chip = screen.getByTestId("mode-chip", { visible: true }).first();
		await chip.click();
		await screen.getByRole("button", { name: "Turn on YOLO" }).click();
		await proveInSheet(screen);
		await expect(chip).toHaveAttribute("data-yolo", "true");
		expect(await first).toMatchObject({ result: { decision: "allow-once" } });
		expect(await ask()).toMatchObject({ result: { decision: "allow-once" } });
		await chip.click();
		await screen.getByRole("button", { name: "Turn off YOLO" }).click();
		await expect(chip).not.toHaveAttribute("data-yolo", "true");
		const manual = ask();
		await once.click();
		expect(await manual).toMatchObject({ result: { decision: "allow-once" } });
	});

	test("share live session and open shared conversation @real", async ({
		browser,
		screen,
		request,
		services,
	}) => {
		const { url, controlUrl } = services.real;
		const local = url.replace("127.0.0.1", "localhost");
		const { reviewer, teammatePort } = await realAgents(request, controlUrl);
		await realPasskey(browser, request, url);
		await browser.goto(`${local}/#/a/${encodeURIComponent(reviewer)}`);
		const getSharing = () =>
			apiGet<Record<string, unknown>>(
				request,
				`${local}/api/v1/agents/${encodeURIComponent(reviewer)}/sharing`,
			);
		await screen.getByRole("button", { name: "Share session" }).click();
		await screen
			.getByRole("alertdialog")
			.getByRole("button", { name: "Share session" })
			.click();
		await proveInSheet(screen);
		await expect.poll(getSharing).toMatchObject({ shared: true });

		const home = `http://localhost:${teammatePort}`;
		const peer = await browser.newTab();
		await browser.goto(home);
		await withPasskey(browser, request, { mock: false });
		expect(
			(
				await apiGet<{ items: { name: string }[] }>(
					request,
					`${home}/api/v1/agents`,
				)
			).items.map((i) => i.name),
		).toEqual(["reviewer"]);
		await browser.goto(`${home}/#/a/${encodeURIComponent(reviewer)}`);
		await screen
			.getByRole("button", { name: "Verify to read conversation" })
			.click();
		await proveInSheet(screen);
		const draft = browser
			.locator(".composer-input")
			.filter({ hasText: /^[\s\S]*$/ })
			.first();
		await draft.fill("team browser message");
		const sent = browser.waitForResponse(
			(r) =>
				r.url.endsWith("/send") &&
				r.request.method === "POST" &&
				r.status >= 200 &&
				r.status < 300,
		);
		await draft.press("ControlOrMeta+Enter");
		expect(await sent).toBeOK();
		const answer = request.post(`${controlUrl}/reviewer-approval`);
		await screen
			.getByRole("button", { name: /^Allow once/, visible: true })
			.first()
			.click();
		expect(await answer).toBeOK();
		await peer.close();

		await browser.goto(`${local}/#/a/${encodeURIComponent(reviewer)}`);
		await screen.getByRole("button", { name: /^Shared \(/ }).click();
		await screen.getByRole("button", { name: "Stop sharing" }).click();
		if (
			await screen.getByRole("dialog", { name: "Confirm it's you" }).isVisible()
		)
			await proveInSheet(screen);
		await expect.poll(getSharing).toMatchObject({ shared: false });
	});

	test("tree, media PDF/screenshot, live stream, subagents, and worktree changes @real", async ({
		browser,
		screen,
		request,
		services,
	}) => {
		test.slow();
		const { controlUrl } = services.real;
		const { fixer, differ } = await realAgents(request, controlUrl);
		const h = await openRealHome(browser, request);
		await expect(
			browser.locator(`[data-node="m:${h.machineId}"]`),
		).toContainText("studio");
		await browser
			.locator(`[data-node="m:${h.machineId}/p:demo"] .chev`)
			.click();
		await expect(
			browser.locator(".tree [data-agent]").filter({ hasText: "fixer" }),
		).toBeVisible();
		await browser.goto("/#/needs");
		await expect(
			browser.locator(".needs-list").getByRole("button", {
				name: /^docs-writer, Answer, studio, Which README section should the lock note go in\?/,
			}),
		).toBeVisible();

		await browser.goto(`/#/a/${encodeURIComponent(fixer)}`);
		await expect(browser.locator(".session-header h1")).toHaveText("fixer");
		await expect(browser.locator(".transcript")).toContainText(
			"Fix the token refresh race",
		);
		expect(await request.post(`${controlUrl}/append-media`)).toBeOK();
		const doc = browser
			.locator(".ds-doc")
			.filter({ hasText: "refresh-flow.pdf" });
		await expect(doc).toContainText("PDF · 2 pages", { timeout: 10_000 });
		await expect(
			browser.locator(".tool-images img.transcript-image").last(),
		).toHaveAttribute("src", /^blob:/);
		await doc.click();
		await expect(browser.locator('.ds-pdf iframe[src^="blob:"]')).toBeVisible();
		await browser.keyboard.press("Escape");

		const marker = `live line ${Date.now()}`;
		expect(
			await request.post(
				`${controlUrl}/append?text=${encodeURIComponent(marker)}`,
			),
		).toBeOK();
		await expect(browser.locator(".transcript")).toContainText(marker, {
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
		await browser.evaluate(() => {
			localStorage.setItem("pulsar.showFinishedSubagents", "1");
			return true;
		});
		await browser.goto("/");
		await browser.reload();
		await expect(
			browser.locator(`[data-node="m:${h.machineId}"]`),
		).toBeVisible();
		const demo = browser.locator(`[data-node="m:${h.machineId}/p:demo"]`);
		if ((await demo.getAttribute("aria-expanded")) !== "true")
			await browser
				.locator(`[data-node="m:${h.machineId}/p:demo"] .chev`)
				.click();
		await browser.locator(`[data-subs="${fixer}"]`).click();
		await browser
			.locator(".tree [data-subagent]")
			.filter({ hasText: "Find refresh callers" })
			.click();
		const view = browser.locator(`[data-subagent-page="${sub}"]`);
		await expect(view).toContainText("Found 3 callers of refresh().");
		const sent = browser.waitForResponse(
			(r) => r.url.endsWith("/api/v1/send") && r.request.method === "POST",
		);
		await browser
			.locator(`[data-subagent-page="${sub}"] .composer-input`)
			.fill("which caller is hot?");
		await browser.keyboard.press("ControlOrMeta+Enter");
		const prove = screen.getByRole("dialog", { name: "Confirm it's you" });
		if (await prove.isVisible().catch(() => false))
			await prove.getByRole("button", { name: "Send without proving" }).click();
		expect(
			(
				(await (await sent).json()) as { receipts: { agentId: string }[] }
			).receipts.map((r) => r.agentId),
		).toEqual([fixer]);

		await browser.goto(`/#/a/${encodeURIComponent(differ)}`);
		await screen.getByRole("button", { name: /^Changes/ }).click();
		const panel = screen.getByRole("complementary", { name: "Changes" });
		await expect(
			browser.locator('aside[aria-label="Changes"] .cv-branch'),
		).toContainText("fix-lock");
		await browser
			.locator('aside[aria-label="Changes"] .cv-file')
			.filter({ hasText: "lock.ts" })
			.click();
		await expect(
			browser.locator('aside[aria-label="Changes"] .ds-diff-row.add'),
		).toContainText("export const locked = true;");
		const editMark = `edited ${Date.now()}`;
		expect(
			await request.post(
				`${controlUrl}/edit?path=${encodeURIComponent("src/lock.ts")}&text=${encodeURIComponent(editMark)}`,
			),
		).toBeOK();
		await expect(
			browser.locator('aside[aria-label="Changes"] .ds-diff-row.add').last(),
		).toContainText(editMark, { timeout: 10_000 });
		expect(
			(
				await request.get(
					`/api/v1/agents/${encodeURIComponent(differ)}/changes/file?path=${encodeURIComponent("../state/pulsar.db")}`,
					{ headers: H },
				)
			).status,
		).toBe(404);
		void panel;
	});

	test("receipts, queue promote, retry dedup, proven framing, stop, and broadcast @real", async ({
		browser,
		screen,
		request,
		services,
		errors,
	}) => {
		test.slow();
		const { url, controlUrl } = services.real;
		const local = url.replace("127.0.0.1", "localhost");
		const { reviewer, fixer } = await realAgents(request, controlUrl);
		await openRealHome(browser, request);
		await browser.goto(`/#/a/${encodeURIComponent(reviewer)}`);
		const text = `check the lock ${Date.now()}`;
		await chooseDelivery(browser, screen, "Send now");
		await browser.locator(".composer-input").fill(text);
		await browser.keyboard.press("ControlOrMeta+Enter");
		await expect(browser.locator(".receipt-line")).toContainText(
			`reviewer got: ${text}`,
			{ timeout: 10_000 },
		);

		const qBody = `promote once ${Date.now()}`;
		await chooseDelivery(browser, screen, "Next turn");
		await browser.locator(".composer-input").fill(qBody);
		await browser.keyboard.press("ControlOrMeta+Enter");
		const strip = screen.getByTestId("queue-strip");
		await expect(strip).toContainText(qBody);
		await strip.getByRole("button", { name: /^Send now/ }).click();
		await expect
			.poll(
				async () =>
					(
						(await (
							await request.get(
								`${controlUrl}/pushes?body=${encodeURIComponent(qBody)}`,
							)
						).json()) as { count: number }
					).count,
			)
			.toBe(1);

		const seen: { clientId?: string; id?: string }[] = [];
		await browser.route("**/api/v1/send", async (route) => {
			const req = JSON.parse(route.request.postData ?? "{}") as {
				clientId?: string;
			};
			const res = await route.fetch();
			const body = (await res.json()) as { message?: { id: string } };
			seen.push({ clientId: req.clientId, id: body.message?.id });
			if (seen.length === 1) await route.abort();
			else
				await route.fulfill({
					status: res.status,
					headers: res.headers,
					body: await res.text(),
				});
		});
		await chooseDelivery(browser, screen, "Send now");
		await browser
			.locator(".composer-input")
			.fill(`send this once ${Date.now()}`);
		await browser.keyboard.press("ControlOrMeta+Enter");
		await expect.poll(() => seen.length).toBe(1);
		await screen.getByRole("button", { name: "Retry" }).last().click();
		await expect.poll(() => seen.length).toBe(2);
		expect(seen[1]).toEqual(seen[0]);
		await browser.unroute("**/api/v1/send");
		allowError(errors, /net::ERR_FAILED|Failed to fetch/);

		await realPasskey(browser, request, url);
		await openRealHome(browser, request, local);
		await browser.goto(`${local}/#/a/${encodeURIComponent(reviewer)}`);
		const nav = screen
			.getByRole("button", { name: /^Confirm it's you: / })
			.first();
		if (/Not confirmed/.test((await nav.getAttribute("aria-label")) ?? "")) {
			await nav.click();
			const sheet = screen.getByRole("dialog", { name: "Confirm it's you" });
			await sheet.getByRole("button", { name: /^Prove with/ }).click();
			await sheet.getByRole("button", { name: "Close" }).click();
		}
		const body = `tighten the refresh lock ${Date.now()}`;
		await chooseDelivery(browser, screen, "Send now");
		await browser.locator(".composer-input").fill(body);
		const sent = browser.waitForResponse(
			(r) => r.url.endsWith("/api/v1/send") && r.request.method === "POST",
		);
		await browser.keyboard.press("ControlOrMeta+Enter");
		const id = ((await (await sent).json()) as { message: { id: string } })
			.message.id;
		let wire = "";
		await expect
			.poll(async () => {
				const r = await request.get(`${controlUrl}/push?id=${id}`);
				wire =
					r.status >= 200 && r.status < 300
						? ((await r.json()) as { text: string }).text
						: "";
				return wire;
			})
			.not.toBe("");
		expect(wire).toMatch(
			new RegExp(
				`^\\[human operator - [^\\]\\n]+\\] ${body}\n— via Pulsar from \\S+ · (waiting for your reply|reply): respond ${id}$`,
			),
		);
		await request.post(`${controlUrl}/push?id=${id}`);
		await browser.goto(`${local}/#/a/${encodeURIComponent(fixer)}`);
		await expect(
			browser.locator(`[data-pulsar-id="${id}"] .ds-bubble`),
		).toHaveText(body, { timeout: 15_000 });

		await browser.goto(`${local}/#/a/${encodeURIComponent(reviewer)}`);
		await browser.keyboard.press("ControlOrMeta+.");
		await screen
			.getByRole("alertdialog", { name: "Confirm stop" })
			.getByRole("button", { name: "Stop this turn" })
			.click();
		await expect(browser.locator(".toast")).toHaveText(
			"Stopped reviewer's turn",
		);

		await browser.goto(`/#/broadcast?s=${encodeURIComponent("project=api")}`);
		await expect(screen.getByTestId("match-count")).toHaveText(
			"3 agents on 1 machine",
		);
		await screen.getByLabel("Message to agents").fill("api freeze in 10 min");
		await screen.getByRole("button", { name: /^Send to 3/ }).click();
		await screen.getByRole("button", { name: "Confirm send to 3" }).click();
		await expect(browser.locator(".receipt-summary")).toContainText(
			/handed over|waiting|delivered/i,
			{ timeout: 8000 },
		);
	});

	test("no Subagents bar for an agent with none listed @real", {
		tags: ["phone"],
	}, async ({ browser, request, services }) => {
		const ids = await realAgents(request, services.real.controlUrl);
		for (const [id, name] of [
			[ids.fixer, "fixer"],
			[ids.reviewer, "reviewer"],
		] as const) {
			await browser.goto(`/#/a/${encodeURIComponent(id)}`);
			const phone = await isPhone(browser);
			const header = phone
				? browser.locator(".p-agent-header").last()
				: browser.locator(".session-header").first();
			await expect(header).toContainText(name, { timeout: 15_000 });
			await expect(browser.locator("[data-subs-section]")).toHaveCount(0);
			await expect(browser.locator(".p-subs-bar")).toHaveCount(0);
		}
	});
});

async function chooseDelivery(browser: Browser, screen: Screen, name: string) {
	const chip = screen.getByRole("button", { name: /^Delivery: / });
	await chip.click();
	await screen.getByRole("menuitemradio", { name }).click();
	await expect(screen.getByRole("menu", { name: /^Delivery/ })).toHaveCount(0);
	await expect(chip).toBeFocused();
}
