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
import { apiGet, copies, isPhone, mockPost, recordCopies } from "./helpers.ts";

const showFinished = (page: Page) =>
	page.addInitScript(() =>
		localStorage.setItem("pulsar.showFinishedSubagents", "1"),
	);

async function openApparish(page: Page) {
	await ready(page);
	const apparish = page.locator('[data-node="m:studio/p:apparish"]');
	if ((await apparish.getAttribute("aria-expanded")) !== "true")
		await apparish.locator(".chev").click();
}

async function openChildFromCard(page: Page, id: string) {
	const { callId } = await apiGet<{ callId: string }>(
		page.request,
		`/api/v1/subagents/${encodeURIComponent(id)}`,
	);
	expect(callId).toBeTruthy();
	const card = page.locator(`.ds-task[data-call-id="${callId}"]`);
	const earliest = page.locator(".ds-conv [data-msg-id]").first();
	await expect(earliest).toBeAttached();
	while (!(await card.count())) {
		const prev = await earliest.getAttribute("data-msg-id");
		await page
			.getByRole("button", { name: "Load earlier messages" })
			.last()
			.click();
		await expect(earliest).not.toHaveAttribute("data-msg-id", prev!);
	}
	await card.locator(".ds-tool-head").click();
	const link = card.locator(`[data-subagent-link="${id}"]`);
	await expect(link).toBeVisible();
	await link.click();
}

childChangesTest();

test.describe("subagent transcripts", () => {
	test("a nested task opens only the child started in this chat", async ({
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
				const response = await route.fetch();
				const list = await response.json();
				for (const row of list.items) {
					if (row.id === nested || row.id === `${root}/sub:a1explore`)
						row.callId = callId;
				}
				if (
					new URL(route.request().url()).searchParams.get("includeOlder") !==
					"1"
				)
					list.items = list.items.filter(
						(row: { id: string }) => row.id !== nested,
					);
				await route.fulfill({ response, json: list });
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
	});

	test("copy a child reply preserves its original markdown", async ({
		page,
		request,
		isMobile,
	}) => {
		await recordCopies(page);
		const parent = await agentId(request, "name=apparish-auth");
		await page.goto(`/#/s/${encodeURIComponent(`${parent}/sub:a3nested`)}`);
		const turn = page
			.locator(".ds-turn--assistant")
			.filter({ hasText: "--rerun-each" })
			.last();
		await expect(turn).toBeVisible();
		if (isMobile) {
			await turn.evaluate((target) => {
				const event = new Event("touchstart", { bubbles: true });
				Object.defineProperty(event, "touches", {
					value: [{ clientX: 20, clientY: 20 }],
				});
				target.dispatchEvent(event);
			});
			const copy = page
				.getByTestId("actions")
				.getByRole("button", { name: "Copy", exact: true });
			await expect(copy).toBeVisible();
			await turn.dispatchEvent("touchend");
			await copy.click();
		} else {
			await turn.hover();
			await expect(
				turn.getByRole("button", { name: "Copy message", exact: true }),
			).toBeVisible();
			await turn.click({ button: "right" });
			await page
				.getByRole("menuitem", { name: "Copy message", exact: true })
				.click();
		}
		await expect
			.poll(() => copies(page))
			.toContain("`--rerun-each` and `--timeout`.");
	});

	test("a child with two delivery routes keeps drafts and sends separate", async ({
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
		await expect(route).toHaveValue("direct");
		await input.fill("Private draft");
		await route.selectOption("parent");
		await expect(input).toHaveValue("");
		await input.fill("Forwarded draft");
		await route.selectOption("direct");
		await expect(input).toHaveValue("Private draft");
		await route.selectOption("parent");
		await expect(input).toHaveValue("Forwarded draft");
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

	test("Find reveals an older match in the selected child transcript", async ({
		page,
		request,
	}) => {
		const parent = await agentId(request, "name=apparish-auth");
		const child = `${parent}/sub:a1explore`;
		const cursors: Array<string | null> = [];
		await page.route("**/api/v1/search/messages?**", async (route) => {
			const params = new URL(route.request().url()).searchParams;
			expect(params.get("agent")).toBe(child);
			const cursor = params.get("cursor");
			cursors.push(cursor);
			if (!cursor)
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
		await expect(
			view.getByText("List every caller of refresh().", { exact: true }),
		).toHaveCount(0);
		await page.getByRole("button", { name: "Find in messages" }).click();
		await view.getByRole("searchbox").fill("every caller");
		await expect(view.locator("[data-find-current]")).toContainText(
			"List every caller of refresh()",
		);
		await expect(view.locator("[data-find-current]")).toBeInViewport();
		expect(cursors).toEqual([null, "older"]);
		await view.getByRole("button", { name: "Close find" }).click();
		await page.goto("about:blank");
	});
});

test("child Stop confirms the exact target, waits for proof and reports its receipt", async ({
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
		const response = await route.fetch();
		await route.fulfill({
			response,
			json: { ...(await response.json()), canStop: true },
		});
	});
	const received: string[] = [];
	const held = Promise.withResolvers<void>();
	await page.route("**/api/v1/agents/*/stop", async (route) => {
		expect(route.request().headers().authorization).toMatch(/^Bearer /);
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
	const hash = `#/s/${encodeURIComponent(id)}`;
	await page.goto(`${localhostBase()}/${hash}`);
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
	await expect(confirm).toBeVisible();
	await page
		.getByRole("button", { name: "Cancel", exact: true })
		.last()
		.click();
	await expect(confirm).toBeHidden();
	await stop.click();
	await page.evaluate((p) => {
		location.hash = `#/a/${encodeURIComponent(p)}`;
	}, parent);
	await expect(confirm).toBeHidden();
	await page.evaluate((h) => {
		location.hash = h;
	}, hash);
	await stop.click();
	await confirm.click();
	const proof = page.getByRole("dialog", { name: "Prove Human" });
	await expect(proof).toBeVisible();
	await proof
		.getByRole("button", { name: /close|cancel/i })
		.first()
		.click();
	await expect(proof).toBeHidden();
	await expect(stop).toBeEnabled();
	expect(received).toEqual([]);
	await stop.click();
	await confirm.click();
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
	).toContainText("Couldn't stop Find other refresh callers");
	expect(received).toEqual([id, id]);
	expect(errors).toEqual([expect.stringContaining("503")]);
	errors.splice(0, 1);
	await page.route("**/api/v1/hello", async (route) => {
		const res = await route.fetch();
		const hello = await res.json();
		await route.fulfill({
			response: res,
			json: {
				...hello,
				features: hello.features.filter((f: string) => f !== "stop"),
			},
		});
	});
	await page.reload();
	await expect(page.locator("[data-subagent-page]").last()).toContainText(
		"List every caller of refresh().",
	);
	await expect(stop).toHaveCount(0);
});

test("a child waiting on the user shows Needs you in the list and header", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const parent = await agentId(request, "name=apparish-auth");
	const child = `${parent}/sub:a1explore`;
	const row = (s: SubagentRow) =>
		s.id === child ? { ...s, needsYou: true } : s;
	await page.route("**/api/v1/agents/*/subagents", async (route) => {
		const response = await route.fetch();
		const list = await response.json();
		await route.fulfill({
			response,
			json: { ...list, items: list.items.map(row) },
		});
	});
	await page.route("**/api/v1/subagents/*", async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, json: row(await response.json()) });
	});
	await ready(page);
	await page.goto(`/#/a/${encodeURIComponent(parent)}`);
	if (!phone) {
		const project = page.locator('[data-node="m:studio/p:apparish"]');
		if ((await project.getAttribute("aria-expanded")) !== "true")
			await project.locator(".chev").click();
	}
	const toggle = phone
		? page.locator(`[data-subs-section="${parent}"] .p-sa-toggle`).last()
		: page.locator(`[data-subs="${parent}"]`);
	await toggle.click();
	const item = page.locator(`[data-subagent="${child}"]`).last();
	await expect(item).toContainText("Needs you");
	await item.click();
	const header = phone
		? page.locator(".p-sub-header").last()
		: page.locator(".sub-title");
	await expect(header).toContainText("Needs you");
});

test("a hidden finished subagent opens from the parent's card", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const auth = await agentId(request, "name=apparish-auth");
	if (phone) await ready(page);
	await page.goto(`/#/a/${encodeURIComponent(auth)}`);
	if (phone)
		await expect(page.locator(".p-nav-title h1")).toHaveText("apparish-auth");
	else {
		await expect(page.locator(".d-session-head h1")).toBeVisible();
		await expect(page.locator(".tree [data-subagent]")).toHaveCount(0);
	}
	const sub = `${auth}/sub:a2fix`;
	await openChildFromCard(page, sub);
	if (phone) {
		await expect(page).toHaveURL(new RegExp(`#/s/${encodeURIComponent(sub)}$`));
		await expect(page.locator(".p-nav-title h1").last()).toHaveText(
			"Write the regression test",
		);
	} else {
		const view = page.locator(`[data-subagent-page="${sub}"]`);
		await expect(view.locator(".sub-title h1")).toHaveText(
			"Write the regression test",
		);
		await expect(view).toContainText(/Finished \d+[smhd] ago/);
		await expect(page.locator(`.tree [data-subagent="${sub}"]`)).toHaveCount(0);
	}
});

test("finished subagents stay hidden until Settings shows them", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const auth = await agentId(request, "name=apparish-auth");
	if (phone) {
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		const sec = page.locator(`[data-subs-section="${auth}"]`);
		await expect(sec.locator(".p-sa-toggle")).toContainText(
			"1 running subagent",
		);
		await sec.locator(".p-sa-toggle").click();
		await expect(sec.locator("[data-subagent]")).toHaveCount(1);
		await page.goto("/#/settings");
		const sw = page.locator('[data-setting="show-finished-subagents"]');
		await sw.click();
		await expect(
			sw.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();
		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		const sec2 = page.locator(`[data-subs-section="${auth}"]`).last();
		const tog2 = sec2.locator(".p-sa-toggle");
		await expect(tog2).toContainText("4 subagents · 1 running");
		if ((await tog2.getAttribute("aria-expanded")) !== "true")
			await tog2.click();
		const done = sec2
			.locator("[data-subagent]")
			.filter({ hasText: "Write the regression test" });
		await expect(done).toContainText(/Finished \d+[smhd] ago/);
		await expect(done).toHaveCSS("opacity", "0.6");
		return;
	}
	await openApparish(page);
	const toggle = page.locator(`[data-subs="${auth}"]`);
	await expect(toggle).toHaveText("1 running subagent");
	await toggle.click();
	const rows = page.locator(".tree [data-subagent]");
	await expect(rows).toHaveCount(1);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.getByRole("dialog", { name: "Settings" })
		.getByRole("switch", { name: "Show idle and finished subagents" })
		.click();
	await page.keyboard.press("Escape");
	await expect(toggle).toHaveText("4 subagents · 1 running");
	await expect(rows).toHaveCount(4);
	const done = rows.filter({ hasText: "Write the regression test" });
	await expect(done).toContainText(/Finished \d+[smhd] ago/);
	await expect(done).toHaveCSS("opacity", "0.6");
	await page.reload();
	await expect(page.locator(`[data-subs="${auth}"]`)).toHaveText(
		"4 subagents · 1 running",
	);
});

test("agents without subagents omit subagent disclosure", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	await showFinished(page);
	const codex = await agentId(request, "name=codex@apparish");
	const auth = await agentId(request, "name=apparish-auth");
	if (phone) {
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(codex)}`);
		await expect(page.locator(".p-nav-title h1")).toHaveText("codex@apparish");
		await expect(page.locator(`[data-subs-section="${codex}"]`)).toHaveCount(0);
		await expect(page.locator(".p-content").last()).not.toContainText(
			/subagent/i,
		);
		return;
	}
	await openApparish(page);
	await expect(page.locator(`[data-subs="${auth}"]`)).toBeVisible();
	await expect(page.locator(`[data-subs="${codex}"]`)).toHaveCount(0);
	await page.goto(`/#/a/${encodeURIComponent(codex)}`);
	await expect(page.locator(".session-header h1")).toHaveText("codex@apparish");
	await expect(page.locator(".session-header")).not.toContainText(/subagent/i);
});

test("desktop expands subagents, messages via parent, and checks direct delivery", async ({
	page,
	request,
}) => {
	test.skip(isPhone(), "desktop only");
	const auth = await agentId(request, "name=apparish-auth");
	await showFinished(page);
	await openApparish(page);
	const toggle = page.locator(`[data-subs="${auth}"]`);
	await toggle.click();
	const rows = page.locator(".tree [data-subagent]");
	await expect(rows).toHaveCount(4);
	const pad = (name: string) =>
		rows
			.filter({ hasText: name })
			.evaluate((el) =>
				Number.parseFloat((el as HTMLElement).style.paddingLeft),
			);
	expect(await pad("Check the test runner flags")).toBeGreaterThan(
		await pad("Write the regression test"),
	);
	const body = await apiGet<{ items: { id: string }[] }>(
		request,
		"/api/v1/agents?selector=*&limit=500",
	);
	expect(body.items.some((a) => a.id.includes("/sub:"))).toBe(false);
	await rows.filter({ hasText: "Write the regression test" }).click();
	const sub = `${auth}/sub:a2fix`;
	const pageEl = page.locator(`[data-subagent-page="${sub}"]`);
	await expect(pageEl.locator(".sub-title h1")).toHaveText(
		"Write the regression test",
	);
	await expect(pageEl.locator(".sub-note")).toHaveAttribute(
		"data-messaging",
		"parent",
	);
	const sentParent = page.waitForRequest(
		(r) => r.url().endsWith("/api/v1/send") && r.method() === "POST",
	);
	await pageEl.locator(".composer-input").fill("Is the test green?");
	await page.keyboard.press("ControlOrMeta+Enter");
	expect((await sentParent).postDataJSON()).toMatchObject({
		ids: [sub],
		viaParent: true,
	});
	await pageEl.locator(".sub-crumbs button").click();
	await expect(page).toHaveURL(new RegExp(`#/a/${encodeURIComponent(auth)}$`));

	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	const parent = items.find((a) => a.subagents);
	if (!parent) return;
	const directSub = `${parent.id}/sub:ses_mockkid`;
	await page.goto(`/#/s/${encodeURIComponent(directSub)}`);
	const directEl = page.locator(`[data-subagent-page="${directSub}"]`);
	await expect(directEl.locator(".sub-note")).toHaveAttribute(
		"data-messaging",
		"direct",
	);
	const sentDirect = page.waitForRequest((r) =>
		r.url().endsWith("/api/v1/send"),
	);
	await directEl.locator(".composer-input").fill("look at src/");
	await page.keyboard.press("ControlOrMeta+Enter");
	const payload = (await sentDirect).postDataJSON() as {
		ids: string[];
		viaParent?: boolean;
	};
	expect(payload).toMatchObject({ ids: [directSub] });
	expect(payload.viaParent).toBeUndefined();
});

test("phone sends urgent message now to running child after cancelling queued item", async ({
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
	await expect(queue).toContainText("Private child input");
	await queue.getByRole("button", { name: /Cancel/ }).click();
	await expect(queue).toHaveCount(0);
	await expect(
		page.getByText("Message withdrawn").locator("xpath=ancestor::ol"),
	).toHaveAttribute("data-y-position", "top");
	await view.getByRole("radio", { name: "Send now" }).click();
	await view.getByRole("textbox", { name: "Message" }).fill("check this first");
	const sent = page.waitForRequest((r) => r.url().endsWith("/api/v1/send"));
	await view.getByRole("button", { name: "Send", exact: true }).click();
	expect((await sent).postDataJSON()).toMatchObject({
		ids: [id],
		priority: "urgent",
	});
});
