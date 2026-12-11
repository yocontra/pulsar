import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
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
	for (const mobile of [false, true]) {
		test(`share live session and open shared conversation on ${mobile ? "phone" : "desktop"} @real`, async ({
			page,
			request,
			context,
		}) => {
			if (mobile) await page.setViewportSize({ width: 390, height: 844 });
			const { reviewer, teammatePort } = await realAgents(request);
			await realPasskey(page, request, context);
			await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
			const sharingBtn = async (shared: boolean) => {
				if (mobile)
					await page.getByRole("button", { name: "More", exact: true }).click();
				return page.getByRole(mobile ? "menuitem" : "button", {
					name: shared
						? mobile
							? "Make personal"
							: "Shared"
						: "Share session",
					exact: true,
				});
			};
			const getSharing = async () =>
				(
					await request.get(
						`${REAL_LOCAL}/api/v1/agents/${encodeURIComponent(reviewer)}/sharing`,
						{ headers: H },
					)
				).json();
			await (await sharingBtn(false)).click();
			await proveInSheet(page);
			await expect.poll(getSharing).toMatchObject({ shared: true });

			const [home, peer] = [
				`http://localhost:${teammatePort}`,
				await context.newPage(),
			];
			if (mobile) await peer.setViewportSize({ width: 390, height: 844 });
			await peer.goto(home);
			await withPasskey(peer, request, context, { mock: false });
			expect(
				(
					(
						await (
							await request.get(`${home}/api/v1/agents`, { headers: H })
						).json()
					).items as { name: string }[]
				).map((i) => i.name),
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
					r.url().endsWith("/send") &&
					r.request().method() === "POST" &&
					r.ok(),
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
			await (await sharingBtn(true)).click();
			if (await page.getByRole("dialog", { name: "Prove Human" }).isVisible())
				await proveInSheet(page);
			await expect.poll(getSharing).toMatchObject({ shared: false });
		});
	}

	test("tree, media PDF/screenshot, live stream, subagents, and worktree changes @real", async ({
		page,
		request,
	}) => {
		const { fixer, differ } = await realAgents(request);
		const h = await openRealHome(page, request);
		expect(h.features).toContain("stop");
		await expect(page.locator(`[data-node="m:${h.machineId}"]`)).toContainText(
			"studio",
		);
		await page.locator(`[data-node="m:${h.machineId}/p:demo"] .chev`).click();
		await expect(
			page.locator(".tree [data-agent]", { hasText: "fixer" }),
		).toBeVisible();
		await expect(
			page.getByRole("button", {
				name: /Which README section should the lock note go in\?.*docs-writer on studio/,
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
		const tr = (await (
			await request.get(
				`/api/v1/agents/${encodeURIComponent(fixer)}/transcript`,
				{ headers: H },
			)
		).json()) as {
			events: { documents?: { url: string }[] }[];
		};
		const url = tr.events.find((e) => e.documents)?.documents?.[0]?.url ?? "";
		expect(url).not.toBe("");
		const bytes = await request.get(url, { headers: H });
		expect(bytes.headers()["content-type"]).toBe("application/pdf");
		expect(bytes.headers()["x-content-type-options"]).toBe("nosniff");
		expect(bytes.headers()["content-security-policy"]).toContain("sandbox");
		expect((await bytes.body()).subarray(0, 5).toString()).toBe("%PDF-");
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

		const list = await apiGet<{
			items: { id: string; name: string; state: string }[];
		}>(request, `/api/v1/agents/${encodeURIComponent(fixer)}/subagents`);
		const sub = `${fixer}/sub:a0demo0subagent`;
		expect(list.items).toMatchObject([
			{ id: sub, name: "Find refresh callers", state: "done" },
		]);
		expect(
			(
				await apiGet<{ items: { id: string }[] }>(
					request,
					"/api/v1/agents?limit=200",
				)
			).items.some((a) => a.id.includes("/sub:")),
		).toBe(false);
		await page.addInitScript(() =>
			localStorage.setItem("pulsar.showFinishedSubagents", "1"),
		);
		await openRealHome(page, request);
		const demo = page.locator(`[data-node="m:${h.machineId}/p:demo"]`);
		if ((await demo.getAttribute("aria-expanded")) !== "true")
			await demo.locator(".chev").click();
		await page.locator(`[data-subs="${fixer}"]`).click();
		await page
			.locator(".tree [data-subagent]", { hasText: "Find refresh callers" })
			.click();
		const view = page.locator(`[data-subagent-page="${sub}"]`);
		await expect(view).toContainText("Found 3 callers of refresh().");
		await expect(view.locator(".sub-note")).toHaveAttribute(
			"data-messaging",
			"parent",
		);
		const sent = page.waitForResponse(
			(r) =>
				r.url().endsWith("/api/v1/send") && r.request().method() === "POST",
		);
		await view.locator(".composer-input").fill("which caller is hot?");
		await page.keyboard.press("ControlOrMeta+Enter");
		const prove = page.getByRole("dialog", { name: "Prove Human" });
		if (await prove.isVisible().catch(() => false))
			await prove.getByRole("button", { name: "Send without proving" }).click();
		const body = (await (await sent).json()) as {
			message: { body: string };
			receipts: { agentId: string }[];
		};
		expect(body.receipts.map((r) => r.agentId)).toEqual([fixer]);
		expect(body.message.body).toContain(
			'For your subagent "Find refresh callers"',
		);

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

	test("receipts, queue promote, retry dedup, proven framing, stop, broadcast, and build cache @real", async ({
		page,
		request,
		context,
		errors,
	}) => {
		const { reviewer, fixer } = await realAgents(request);
		await openRealHome(page, request);
		await page.goto(`/#/a/${encodeURIComponent(reviewer)}`);
		const text = `check the lock ${Date.now()}`;
		await page.getByRole("radio", { name: "Send now" }).click();
		await page.locator(".composer-input").fill(text);
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(page.locator(".receipt-line")).toContainText(
			`reviewer got: ${text}`,
			{ timeout: 10_000 },
		);

		const qBody = `promote once ${Date.now()}`;
		await page
			.getByRole("radio", { name: "Queue" })
			.click()
			.catch(() => {});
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
			const b = (await res.json()) as { message?: { id: string } };
			seen.push({ clientId: req.clientId, id: b.message?.id });
			if (seen.length === 1) await route.abort("failed");
			else await route.fulfill({ response: res });
		});
		await page.getByRole("radio", { name: "Send now" }).click();
		await page.locator(".composer-input").fill(`send this once ${Date.now()}`);
		await page.keyboard.press("ControlOrMeta+Enter");
		await page.getByRole("button", { name: "Retry" }).first().click();
		await expect.poll(() => seen.length).toBe(2);
		expect(seen[1]).toEqual(seen[0]);
		await page.unroute("**/api/v1/send");
		for (let i = errors.length - 1; i >= 0; i--)
			if (/net::ERR_FAILED/.test(errors[i]!)) errors.splice(i, 1);

		const clientId = `c_e2e_${Date.now()}`;
		const post = () =>
			request.post("/api/v1/send", {
				headers: H,
				data: {
					ids: [reviewer],
					body: `api once ${Date.now()}`,
					priority: "urgent",
					clientId,
				},
			});
		const ids = await Promise.all(
			(await Promise.all([post(), post(), post()])).map(
				async (r) =>
					((await r.json()) as { message: { id: string } }).message.id,
			),
		);
		expect(new Set(ids).size).toBe(1);

		await realPasskey(page, request, context);
		await openRealHome(page, request, REAL_LOCAL);
		await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(reviewer)}`);
		const nav = page.getByRole("button", { name: /^Prove Human: / }).first();
		if (/Not proven/.test((await nav.getAttribute("aria-label")) ?? "")) {
			await nav.click();
			const sheet = page.getByRole("dialog", { name: "Prove Human" });
			await sheet.getByRole("button", { name: /^Prove with/ }).click();
			await sheet.getByRole("button", { name: "Close" }).click();
		}
		const body = `tighten the refresh lock ${Date.now()}`;
		await page.getByRole("radio", { name: "Send now" }).click();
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
		await expect(page.locator(".transcript")).not.toContainText(
			`respond ${id}`,
		);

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
		await page.getByLabel("Broadcast message").fill("api freeze in 10 min");
		await page.getByRole("button", { name: /^Send to 3/ }).click();
		await page.getByRole("button", { name: "Confirm send to 3" }).click();
		await expect(page.locator(".receipt-summary")).toContainText(
			/handed over|waiting|delivered/i,
			{ timeout: 8000 },
		);

		const index = await request.get("/", {
			headers: { "Accept-Encoding": "gzip, deflate, br" },
		});
		expect(index.headers()["content-encoding"]).toBe("br");
		expect(index.headers()["cache-control"]).toBe("no-cache");
		const dir = resolve(import.meta.dirname, "../../../dist/web/_app");
		const [name] = readdirSync(dir)
			.filter((f) => f.endsWith(".js"))
			.sort(
				(a, b) => statSync(join(dir, b)).size - statSync(join(dir, a)).size,
			);
		const js = await request.get(`/_app/${name}`, {
			headers: { "Accept-Encoding": "gzip" },
		});
		expect(js.headers()["cache-control"]).toBe(
			"public, max-age=31536000, immutable",
		);
		expect(
			(
				await request.get(`/_app/${name}`, {
					headers: {
						"Accept-Encoding": "gzip",
						"If-None-Match": js.headers().etag!,
					},
				})
			).status(),
		).toBe(304);
	});
});
