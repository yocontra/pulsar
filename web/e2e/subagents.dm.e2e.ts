import type { Page } from "@playwright/test";
import type { SubagentRow } from "../../src/http/wire.ts";
import { childChangesTest } from "./child-changes.shared.ts";
import {
	addAuthenticator,
	agentId,
	expect,
	localhostBase,
	ready,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import { apiGet, isPhone, mockPost } from "./helpers.ts";

const showFinished = (page: Page) =>
	page.addInitScript(() =>
		localStorage.setItem("pulsar.showFinishedSubagents", "1"),
	);
async function openApparish(page: Page) {
	await ready(page);
	const app = page.locator('[data-node="m:studio/p:apparish"]');
	if ((await app.getAttribute("aria-expanded")) !== "true")
		await app.locator(".chev").click();
}

childChangesTest();

test.describe("subagent transcripts", () => {
	test("nested task opens child started in this chat and Find locates older hits", async ({
		page,
		request,
	}) => {
		const root = await agentId(request, "name=apparish-auth");
		const parent = `${root}/sub:a2fix`;
		const nested = `${root}/sub:a3nested`;
		const callId = "child-local-call";
		await page.route(
			`**/api/v1/agents/${encodeURIComponent(root)}/subagents*`,
			async (route) => {
				const res = await route.fetch();
				const list = await res.json();
				for (const row of list.items)
					if (row.id === nested || row.id === `${root}/sub:a1explore`)
						row.callId = callId;
				if (
					new URL(route.request().url()).searchParams.get("includeOlder") !==
					"1"
				)
					list.items = list.items.filter(
						(row: { id: string }) => row.id !== nested,
					);
				await route.fulfill({ response: res, json: list });
			},
		);
		await page.route(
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
		await page.goto(`/#/s/${encodeURIComponent(parent)}`);
		const card = page.locator(
			`[data-subagent-page="${parent}"]:visible .ds-task[data-call-id="${callId}"]`,
		);
		await card.locator(".ds-tool-head").click();
		await expect(card.locator("[data-subagent-link]")).toHaveAttribute(
			"data-subagent-link",
			nested,
		);
		await card.locator("[data-subagent-link]").click();
		await expect(
			page.locator(`[data-subagent-page="${nested}"]:visible`),
		).toContainText("--rerun-each");

		const child = `${root}/sub:a1explore`;
		const cursors: Array<string | null> = [];
		await page.route("**/api/v1/search/messages?**", async (route) => {
			const params = new URL(route.request().url()).searchParams;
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
		await page.route(
			`**/api/v1/agents/${encodeURIComponent(child)}/transcript*`,
			async (route) => {
				const res = await route.fetch();
				const body = await res.json();
				const last = body.events.at(-1);
				for (let i = 0; i < 320; i++)
					body.events.push({
						id: `later-${i}`,
						ts: last.ts + i + 1,
						role: "user",
						kind: "text",
						text: `Later message ${i}`,
					});
				await route.fulfill({ response: res, json: body });
			},
		);
		await page.goto(`/#/s/${encodeURIComponent(child)}`);
		const view = page.locator("[data-subagent-page]");
		await expect(
			view.getByText("Later message 319", { exact: true }),
		).toBeAttached();
		await page.getByRole("button", { name: "Find in messages" }).click();
		await view.getByRole("searchbox").fill("every caller");
		await expect(view.locator("[data-find-current]")).toContainText(
			"List every caller of refresh()",
		);
		expect(cursors).toEqual([null, "older"]);
	});

	test("child delivery routes keep drafts and sends separate", async ({
		page,
		request,
	}) => {
		const parent = await agentId(request, "name=apparish-auth");
		const id = `${parent}/sub:a1explore`;
		const child = encodeURIComponent(id);
		const path = `/api/v1/subagents/${child}`;
		const row = await apiGet<Record<string, unknown>>(request, path);
		await page.route(`**${path}`, (r) =>
			r.fulfill({
				json: {
					...row,
					parentMessageRecipient: "provider-child",
					messaging: { mode: "direct", note: "Goes to the child inbox." },
				},
			}),
		);
		await page.goto(`/#/s/${child}`);
		const chat = page.locator(`[data-subagent-page="${id}"]:visible`);
		const route = chat.getByRole("combobox", { name: "Message route" });
		const input = chat.locator(".composer-input:visible");
		await input.fill("Private draft");
		await route.selectOption("parent");
		await expect(input).toHaveValue("");
		await input.fill("Forwarded draft");
		await route.selectOption("direct");
		await expect(input).toHaveValue("Private draft");
		await route.selectOption("parent");
		const sent = page.waitForRequest(
			(r) => r.url().endsWith("/api/v1/send") && r.method() === "POST",
		);
		await input.press("ControlOrMeta+Enter");
		expect((await sent).postDataJSON()).toMatchObject({
			ids: [id],
			viaParent: true,
			body: "Forwarded draft",
		});
	});
});

test("child Stop confirms target, requires Prove Human, and reports receipt", async ({
	page,
	request,
	context,
	errors,
}) => {
	const phone = isPhone();
	const parent = await agentId(request, "name=apparish-auth");
	const id = `${parent}/sub:a1explore`;
	await resetPasskeys(request);
	await page.route("**/api/v1/subagents/*", async (route) => {
		const r = await route.fetch();
		await route.fulfill({
			response: r,
			json: { ...(await r.json()), canStop: true },
		});
	});
	const received: string[] = [];
	const held = Promise.withResolvers<void>();
	await page.route("**/api/v1/agents/*/stop", async (route) => {
		received.push(
			decodeURIComponent(
				new URL(route.request().url()).pathname.split("/").at(-2)!,
			),
		);
		if (received.length === 1) {
			await held.promise;
			await route.fulfill({
				json: {
					agentId: id,
					result: "pending",
					via: "extension",
					detail: "Awaiting child cancellation.",
				},
			});
		} else
			await route.fulfill({
				status: 503,
				json: { error: "unavailable", message: "Provider is offline" },
			});
	});
	await page.goto(`${localhostBase()}/#/s/${encodeURIComponent(id)}`);
	await addAuthenticator(page, context);
	const stop = page.getByRole("button", {
		name: "Stop Find other refresh callers",
		exact: true,
	});
	const confirm = page.getByRole("button", {
		name: phone ? "Stop Turn" : "Stop this turn",
		exact: true,
	});
	await stop.click();
	await confirm.click();
	const proof = page.getByRole("dialog", { name: "Prove Human" });
	await proof.getByRole("button", { name: /^Prove with/ }).click();
	await expect(proof).toBeHidden();
	try {
		await expect.poll(() => received).toEqual([id]);
		await expect(page.locator(".sub-stop:visible")).toBeDisabled();
	} finally {
		held.resolve();
	}
	await expect(
		page.getByText("Find other refresh callers: Awaiting child cancellation.", {
			exact: true,
		}),
	).toBeVisible();
	await stop.click();
	await confirm.click();
	await expect(
		page.getByText(/Couldn.t stop Find other refresh callers/).last(),
	).toBeVisible();
	expect(errors).toEqual([expect.stringContaining("503")]);
	errors.splice(0, 1);
});

test("Needs-you badge, hidden finished toggle, and parent/direct messaging", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const auth = await agentId(request, "name=apparish-auth");
	const child = `${auth}/sub:a1explore`;
	const row = (s: SubagentRow) =>
		s.id === child ? { ...s, needsYou: true } : s;
	await page.route("**/api/v1/agents/*/subagents", async (r) => {
		const res = await r.fetch();
		const list = await res.json();
		await r.fulfill({
			response: res,
			json: { ...list, items: list.items.map(row) },
		});
	});
	await page.route("**/api/v1/subagents/*", async (r) => {
		const res = await r.fetch();
		await r.fulfill({ response: res, json: row(await res.json()) });
	});
	await ready(page);
	await page.goto(`/#/a/${encodeURIComponent(auth)}`);
	if (phone) {
		const sec = page.locator(`[data-subs-section="${auth}"]`);
		await expect(sec.locator(".p-sa-toggle")).toContainText(
			"1 running subagent",
		);
		await sec.locator(".p-sa-toggle").click();
		await expect(sec.locator(`[data-subagent="${child}"]`)).toContainText(
			"Needs you",
		);
		await page.goto("/#/settings");
		await page.locator('[data-setting="show-finished-subagents"]').click();
		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		await expect(
			page.locator(`[data-subs-section="${auth}"] .p-sa-toggle`).last(),
		).toContainText("4 subagents");
	} else {
		await openApparish(page);
		const toggle = page.locator(`[data-subs="${auth}"]`);
		await expect(toggle).toHaveText("1 running subagent");
		await toggle.click();
		await expect(page.locator(`[data-subagent="${child}"]`)).toContainText(
			"Needs you",
		);
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("dialog", { name: "Settings" })
			.getByRole("switch", { name: "Show idle and finished subagents" })
			.click();
		await page.keyboard.press("Escape");
		await expect(toggle).toHaveText("4 subagents · 1 running");
		const rows = page.locator(".tree [data-subagent]");
		await expect(rows).toHaveCount(4);
		await rows.filter({ hasText: "Write the regression test" }).click();
		const sent = page.waitForRequest(
			(r) => r.url().endsWith("/api/v1/send") && r.method() === "POST",
		);
		await page.locator(".composer-input").fill("Is the test green?");
		await page.keyboard.press("ControlOrMeta+Enter");
		expect((await sent).postDataJSON()).toMatchObject({
			ids: [`${auth}/sub:a2fix`],
			viaParent: true,
		});
	}
});

test("phone sends urgent message now after cancelling queued item", async ({
	page,
	request,
}) => {
	test.skip(!isPhone(), "phone only");
	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	const parent = items.find((a) => a.subagents?.total);
	expect(parent).toBeDefined();
	const id = `${parent!.id}/sub:ses_mockkid`;
	await mockPost(request, "queue", {
		agent: id,
		items: [
			{ body: "Private child input", state: "steering", priority: "urgent" },
		],
	});
	await page.goto(`/#/s/${encodeURIComponent(id)}`);
	const view = page.locator(`[data-subagent-page="${id}"]`);
	const queue = view.getByTestId("queue-strip");
	await queue.getByRole("button", { name: /Queued/ }).click();
	await queue.getByRole("button", { name: /Cancel/ }).click();
	await expect(queue).toHaveCount(0);
	await view.getByRole("radio", { name: "Send now" }).click();
	await view.getByRole("textbox", { name: "Message" }).fill("check this first");
	const sent = page.waitForRequest((r) => r.url().endsWith("/api/v1/send"));
	await view.getByRole("button", { name: "Send", exact: true }).click();
	expect((await sent).postDataJSON()).toMatchObject({
		ids: [id],
		priority: "urgent",
	});
});

test("finished hidden subagent opens from card and omits disclosure when absent", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const auth = await agentId(request, "name=apparish-auth");
	await showFinished(page);
	await page.goto(`/#/a/${encodeURIComponent(auth)}`);
	await expect(page.locator(".tree [data-subagent]")).toHaveCount(0);
	const codex = await agentId(request, "name=codex@apparish");
	await openApparish(page);
	await expect(page.locator(`[data-subs="${codex}"]`)).toHaveCount(0);
});
