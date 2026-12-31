import type { SubagentRow } from "../../src/http/wire.ts";
import {
	agentId,
	describe,
	expect,
	localhostBase,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { apiGet, isPhone } from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";

describe("subagent transcripts", () => {
	test("nested task opens child, Find locates older hits, and delivery routes isolate drafts", async ({
		browser,
		screen,
		request,
	}) => {
		const root = await agentId(request, "name=apparish-auth");
		const [parent, nested, child] = [
			`${root}/sub:a2fix`,
			`${root}/sub:a3nested`,
			`${root}/sub:a1explore`,
		];
		const callId = "child-local-call";
		await browser.route(
			`**/api/v1/agents/${encodeURIComponent(root)}/subagents*`,
			async (route) => {
				const res = await route.fetch();
				const list = (await res.json()) as {
					items: { id: string; callId?: string }[];
				};
				for (const r of list.items)
					if (r.id === nested || r.id === child) r.callId = callId;
				if (new URL(route.request.url).searchParams.get("includeOlder") !== "1")
					list.items = list.items.filter(
						(r: { id: string }) => r.id !== nested,
					);
				await route.fulfill({
					status: res.status,
					headers: res.headers,
					json: list as never,
				});
			},
		);
		await browser.route(
			`**/api/v1/agents/${encodeURIComponent(parent)}/transcript*`,
			(route) =>
				route.fulfill({
					json: {
						available: true,
						cursor: null,
						events: [
							{
								id: "child-task",
								ts: 1,
								role: "assistant",
								kind: "tool_call",
								text: "",
								tool: {
									name: "Task",
									callId,
									input: { description: "Inspect compiler flags" },
									done: true,
								},
							},
						],
					},
				}),
		);
		await browser.goto(`/#/s/${encodeURIComponent(parent)}`);
		await browser
			.locator(
				`[data-subagent-page="${parent}"] .ds-task[data-call-id="${callId}"] .ds-tool-head`,
			)
			.click();
		const link = browser.locator(
			`[data-subagent-page="${parent}"] .ds-task[data-call-id="${callId}"] [data-subagent-link]`,
		);
		await expect(link).toHaveAttribute("data-subagent-link", nested);
		await link.click();
		await expect(
			browser.locator(`[data-subagent-page="${nested}"]`),
		).toContainText("--rerun-each");

		const cursors: Array<string | null> = [];
		await browser.route("**/api/v1/search/messages?**", async (route) => {
			const params = new URL(route.request.url).searchParams;
			cursors.push(params.get("cursor"));
			if (!params.get("cursor"))
				return route.fulfill({
					json: {
						q: params.get("q"),
						hits: [],
						agents: [],
						nextCursor: "older",
					},
				});
			await route.continue();
		});
		await browser.goto(`/#/s/${encodeURIComponent(child)}`);
		const view = browser.locator("[data-subagent-page]");
		await screen
			.getByRole("button", { name: "Find in messages" })
			.last()
			.click();
		await view.getByRole("searchbox").fill("every caller");
		await expect(
			browser.locator("[data-subagent-page] [data-find-current]"),
		).toContainText("List every caller of refresh()");
		expect(cursors).toEqual([null, "older"]);

		const childEnc = encodeURIComponent(child);
		const row = await apiGet<Record<string, unknown>>(
			request,
			`/api/v1/subagents/${childEnc}`,
		);
		await browser.route(`**/api/v1/subagents/${childEnc}`, (r) =>
			r.fulfill({
				json: {
					...row,
					parentMessageRecipient: "provider-child",
					messaging: { mode: "direct", note: "Goes to the child inbox." },
				},
			}),
		);
		await browser.reload();
		const chat = browser.locator(`[data-subagent-page="${child}"]`);
		const routeSel = chat.getByRole("combobox", { name: "Message route" });
		const input = browser
			.locator(`[data-subagent-page="${child}"] .composer-input`)
			.last();
		await expect(routeSel).toBeVisible();
		await input.fill("Private draft");
		await routeSel.selectOption({ value: "parent" });
		await expect(input).toHaveValue("");
		await input.fill("Forwarded draft");
		const sent = browser.waitForRequest(
			(r) => r.url.endsWith("/api/v1/send") && r.method === "POST",
		);
		await input.press("ControlOrMeta+Enter");
		expect(JSON.parse((await sent).postData ?? "{}")).toMatchObject({
			ids: [child],
			viaParent: true,
			body: "Forwarded draft",
		});
	});

	test("child Stop confirms target, requires Prove Human, and reports receipt", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const id = `${await agentId(request, "name=apparish-auth")}/sub:a1explore`;
		await resetPasskeys(request);
		await softAuthenticator(browser);
		await browser.route("**/api/v1/subagents/*", async (r) => {
			const res = await r.fetch();
			await r.fulfill({
				status: res.status,
				headers: res.headers,
				json: {
					...((await res.json()) as Record<string, unknown>),
					canStop: true,
				} as never,
			});
		});
		const [received, held] = [[] as string[], Promise.withResolvers<void>()];
		await browser.route("**/api/v1/agents/*/stop", async (r) => {
			received.push(
				decodeURIComponent(new URL(r.request.url).pathname.split("/").at(-2)!),
			);
			await held.promise;
			await r.fulfill({
				json: {
					agentId: id,
					result: "pending",
					via: "extension",
					detail: "Awaiting child cancellation.",
				},
			});
		});
		await browser.goto(
			`${localhostBase(app.baseUrl)}/#/s/${encodeURIComponent(id)}`,
		);
		await screen
			.getByRole("button", { name: "Stop Find other refresh callers" })
			.click();
		await screen.getByRole("button", { name: "Stop this turn" }).click();
		const proof = screen.getByRole("dialog", { name: "Confirm it's you" });
		await proof.getByRole("button", { name: /^Prove with/ }).click();
		await expect(proof).toBeHidden();
		try {
			await expect.poll(() => received).toEqual([id]);
			await expect(browser.locator(".sub-stop").last()).toBeDisabled();
		} finally {
			held.resolve();
		}
		await expect(
			screen.getByText(
				"Find other refresh callers: Awaiting child cancellation.",
			),
		).toBeVisible();
	});

	test("Needs-you badge, finished toggle, and parent/direct messaging", async ({
		browser,
		screen,
		request,
	}) => {
		const auth = await agentId(request, "name=apparish-auth");
		const child = `${auth}/sub:a1explore`;
		const markRow = (s: SubagentRow) =>
			s.id === child ? { ...s, needsYou: true } : s;
		await browser.route("**/api/v1/agents/*/subagents", async (r) => {
			const res = await r.fetch();
			const list = await res.json();
			await r.fulfill({
				status: res.status,
				headers: res.headers,
				json: {
					...(list as Record<string, unknown>),
					items: (list as { items: SubagentRow[] }).items.map(markRow),
				} as never,
			});
		});
		await browser.route("**/api/v1/subagents/*", async (r) => {
			const res = await r.fetch();
			await r.fulfill({
				status: res.status,
				headers: res.headers,
				json: markRow((await res.json()) as SubagentRow) as never,
			});
		});
		await ready(browser);
		await browser.goto(`/#/a/${encodeURIComponent(auth)}`);
		if (await isPhone(browser)) {
			await expect(
				browser.locator(`[data-subs-section="${auth}"] .p-sa-toggle`),
			).toContainText("1 running subagent");
			await browser
				.locator(`[data-subs-section="${auth}"] .p-sa-toggle`)
				.click();
			await expect(
				browser.locator(
					`[data-subs-section="${auth}"] [data-subagent="${child}"]`,
				),
			).toContainText("Needs you");
			await browser.goto("/#/settings");
			await browser.locator('[data-setting="show-finished-subagents"]').click();
			await browser.goto(`/#/a/${encodeURIComponent(auth)}`);
			await expect(
				browser.locator(`[data-subs-section="${auth}"] .p-sa-toggle`).last(),
			).toContainText("4 subagents");
			return;
		}
		await expect(
			browser.locator('[data-node="m:studio/p:apparish"]'),
		).toHaveAttribute("aria-expanded", "true");
		const toggle = browser.locator(`[data-subs="${auth}"]`);
		await expect(toggle).toHaveText("1 running subagent");
		await toggle.click();
		await expect(browser.locator(`[data-subagent="${child}"]`)).toContainText(
			"Needs you",
		);
		await screen.getByRole("button", { name: "Settings" }).click();
		await screen
			.getByRole("navigation", { name: "Settings sections" })
			.getByRole("button", { name: "Appearance" })
			.click();
		await screen
			.getByRole("dialog", { name: "Settings" })
			.getByRole("switch", { name: "Show idle and finished subagents" })
			.click();
		await browser.keyboard.press("Escape");
		await expect(toggle).toHaveText("4 subagents · 1 running");
		const rows = browser.locator(".tree [data-subagent]");
		await expect(rows).toHaveCount(4);
		await rows.filter({ hasText: "Write the regression test" }).click();
		const sent = browser.waitForRequest(
			(r) => r.url.endsWith("/api/v1/send") && r.method === "POST",
		);
		await browser.locator(".composer-input").fill("Is the test green?");
		await browser.keyboard.press("ControlOrMeta+Enter");
		expect(JSON.parse((await sent).postData ?? "{}")).toMatchObject({
			ids: [`${auth}/sub:a2fix`],
			viaParent: true,
		});
	});
});
