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

/** Live turns can place the parent tool call on any earlier transcript page. */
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
		const previous = await earliest.getAttribute("data-msg-id");
		await page
			.getByRole("button", { name: "Load earlier messages" })
			.last()
			.click();
		await expect(earliest).not.toHaveAttribute("data-msg-id", previous!);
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

	test("a Codex spawn result opens the exact nested child with its original output", async ({
		page,
		request,
	}) => {
		const root = await agentId(request, "name=apparish-auth");
		const owner = `${root}/sub:a2fix`;
		const child = `${root}/sub:a3nested`;
		const key = "/root/review/worker";
		const output = JSON.stringify({ task_name: key });
		await page.route(
			`**/api/v1/agents/${encodeURIComponent(root)}/subagents*`,
			async (route) => {
				const response = await route.fetch();
				const list = await response.json();
				for (const row of list.items) {
					row.name = "worker";
					row.codexTaskAddress = key;
				}
				await route.fulfill({ response, json: list });
			},
		);
		await page.route(
			`**/api/v1/agents/${encodeURIComponent(owner)}/transcript*`,
			(route) =>
				route.fulfill({
					json: {
						available: true,
						cursor: null,
						events: [
							{
								id: "call",
								ts: 1,
								role: "tool",
								kind: "tool_call",
								text: "",
								tool: {
									name: "spawn_agent",
									callId: "spawn",
									input: { task_name: "worker", message: "Review outputs" },
								},
							},
							{
								id: "result",
								ts: 2,
								role: "tool",
								kind: "tool_result",
								text: output,
								tool: {
									name: "spawn_agent",
									callId: "spawn",
									detail: { spawnedChildKey: key },
								},
							},
						],
					},
				}),
		);
		await page.goto(`/#/s/${encodeURIComponent(owner)}`);
		const card = page.locator(
			`[data-subagent-page="${owner}"]:visible [data-tool="spawn_agent"]`,
		);
		await card.locator(".ds-tool-head").click();
		await expect(card).toContainText("worker");
		const link = card.locator("[data-subagent-link]");
		await expect(link).toHaveAttribute("data-subagent-link", child);
		await link.click();
		await expect(
			page.locator(`[data-subagent-page="${child}"]:visible`),
		).toContainText("--rerun-each");
	});

	test("copy a child reply preserves its original markdown", async ({
		page,
		request,
		isMobile,
	}) => {
		await recordCopies(page);
		const parent = await agentId(request, "name=apparish-auth");
		const child = encodeURIComponent(`${parent}/sub:a3nested`);
		await page.goto(`/#/s/${child}`);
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

	test("Retry restores a subagent after its detail and transcript reads fail", async ({
		page,
		request,
		errors,
	}) => {
		const parent = await agentId(request, "name=apparish-auth");
		const child = encodeURIComponent(`${parent}/sub:a1explore`);
		const detail = `**/api/v1/subagents/${child}`;
		const transcript = `**/api/v1/agents/${child}/transcript*`;
		await page.route(detail, (route) =>
			route.fulfill({
				status: 502,
				json: {
					error: { code: "failed", message: "Child details unavailable" },
				},
			}),
		);
		await page.route(transcript, (route) =>
			route.fulfill({
				status: 503,
				json: {
					error: { code: "unreachable", message: "Session machine offline" },
				},
			}),
		);
		await page.goto(`/#/s/${child}`);
		const view = page.locator("[data-subagent-page]");
		const alert = view
			.getByRole("alert")
			.filter({ hasText: "Child details unavailable" });
		await expect(alert).toBeVisible();
		await page.unroute(detail);
		await alert.getByRole("button", { name: "Retry" }).click();
		const offline = view
			.getByRole("status")
			.filter({ hasText: "is unreachable" });
		await expect(offline).toBeVisible();
		await page.unroute(transcript);
		await offline.getByRole("button", { name: "Retry" }).click();
		await expect(view.locator("[data-msg-id]").first()).toBeVisible();
		await expect(offline).toHaveCount(0);
		await page.goto("about:blank");
		const injected =
			/Failed to load resource: the server responded with a status of (502|503)\b/;
		for (let i = errors.length - 1; i >= 0; i--) {
			if (injected.test(errors[i]!)) errors.splice(i, 1);
		}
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
		const transcript = `**/api/v1/agents/${encodeURIComponent(child)}/transcript*`;
		await page.route(transcript, async (route) => {
			const res = await route.fetch();
			const body = await res.json();
			const last = body.events.at(-1);
			for (let i = 0; i < 320; i++) {
				body.events.push({
					id: `later-${i}`,
					ts: last.ts + i + 1,
					role: "user",
					kind: "text",
					text: `Later message ${i}`,
				});
			}
			await route.fulfill({ response: res, json: body });
		});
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
	await page.evaluate((parent) => {
		location.hash = `#/a/${encodeURIComponent(parent)}`;
	}, parent);
	await expect(confirm).toBeHidden();
	await page.evaluate((hash) => {
		location.hash = hash;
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

test.describe("subagents (desktop)", () => {
	test("finished subagents are hidden until the setting shows them", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const auth = await agentId(request, "name=apparish-auth");
		await openApparish(page);
		const toggle = page.locator(`[data-subs="${auth}"]`);
		await expect(toggle).toHaveText("1 running subagent");
		await toggle.click();
		const rows = page.locator(".tree [data-subagent]");
		await expect(rows).toHaveCount(1);
		await expect(rows.locator(".d-name")).toHaveText([
			"Find other refresh callers",
		]);

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		const settings = page.getByRole("dialog", { name: "Settings" });
		const sw = settings.getByRole("switch", {
			name: "Show idle and finished subagents",
		});
		await expect(sw).not.toBeChecked();
		await sw.click();
		await expect(sw).toBeChecked();
		await page.keyboard.press("Escape");
		await expect(settings).toBeHidden();

		await expect(toggle).toHaveText("4 subagents · 1 running");
		await expect(rows).toHaveCount(4);
		const done = rows.filter({ hasText: "Write the regression test" });
		await expect(done).toContainText(/Finished \d+[smhd] ago/);
		await expect(done).toHaveCSS("opacity", "0.6");
		await page.reload();
		await expect(page.locator(`[data-subs="${auth}"]`)).toHaveText(
			"4 subagents · 1 running",
		);

		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await page
			.getByRole("dialog", { name: "Settings" })
			.getByRole("switch", { name: "Show idle and finished subagents" })
			.click();
		await page.keyboard.press("Escape");
		await expect(page.locator(`[data-subs="${auth}"]`)).toHaveText(
			"1 running subagent",
		);
	});

	test("an agent whose subagents all stopped shows none by default", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const lead = await agentId(request, "name=chat-blocks");
		const auth = await agentId(request, "name=apparish-auth");
		await openApparish(page);
		await expect(page.locator(`[data-subs="${auth}"]`)).toHaveText(
			"1 running subagent",
		);
		await expect(page.locator(`[data-subs="${lead}"]`)).toHaveCount(0);
		await expect(
			page.locator(".tree [data-subagent]", { hasText: "stopped-mate" }),
		).toHaveCount(0);

		await showFinished(page);
		await page.reload();
		await openApparish(page);
		const toggle = page.locator(`[data-subs="${lead}"]`);
		await expect(toggle).toHaveText("30 subagents");
		await toggle.click();
		const rows = page.locator(".tree [data-subagent]", {
			hasText: "stopped-mate",
		});
		await expect(rows.first()).toBeVisible();
		await expect(rows.first()).toContainText(/Finished \d+[smhd] ago/);
	});

	test("expand an agent's subagents, open one, message it, go back", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const auth = await agentId(request, "name=apparish-auth");
		await showFinished(page);
		await ready(page);
		const apparish = page.locator('[data-node="m:studio/p:apparish"]');
		if ((await apparish.getAttribute("aria-expanded")) !== "true")
			await apparish.locator(".chev").click();
		const toggle = page.locator(`[data-subs="${auth}"]`);
		await expect(toggle).toBeVisible();
		await expect(toggle).toHaveText("4 subagents · 1 running");
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await expect(page.locator(".tree [data-subagent]")).toHaveCount(0);

		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		const rows = page.locator(".tree [data-subagent]");
		await expect(rows).toHaveCount(4);
		await expect(rows.first()).toContainText("Find other refresh callers");
		await expect(rows.first()).toContainText("Running");
		const names = await rows.locator(".d-name").allTextContents();
		expect(names.indexOf("Check the test runner flags")).toBe(
			names.indexOf("Write the regression test") + 1,
		);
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
		await expect(page).toHaveURL(new RegExp(`#/s/${encodeURIComponent(sub)}$`));
		const pageEl = page.locator(`[data-subagent-page="${sub}"]`);
		await expect(pageEl.locator(".sub-title h1")).toHaveText(
			"Write the regression test",
		);
		await expect(pageEl.locator(".sub-crumbs")).toContainText("apparish-auth");
		await expect(pageEl).toContainText(
			"two concurrent refreshes now share one",
		);
		await expect(
			rows.filter({ hasText: "Write the regression test" }),
		).toHaveAttribute("aria-current", "page");

		const note = pageEl.locator(".sub-note");
		await expect(note).toHaveAttribute("data-messaging", "parent");
		await expect(note).toContainText(
			"Send via parent delivers it to apparish-auth",
		);
		await page.setViewportSize({ width: 1720, height: 900 });
		const textLeft = await note.evaluate(
			(element) =>
				element.getBoundingClientRect().left +
				parseFloat(getComputedStyle(element).paddingLeft),
		);
		const prompt = await pageEl.locator(".prompt").boundingBox();
		expect(prompt).not.toBeNull();
		expect(Math.abs(textLeft - prompt!.x)).toBeLessThanOrEqual(1);
		await expect(pageEl.locator(".composer-input")).toHaveAccessibleDescription(
			/Send via parent delivers it to apparish-auth/,
		);
		const sent = page.waitForRequest(
			(r) => r.url().endsWith("/api/v1/send") && r.method() === "POST",
		);
		await pageEl.locator(".composer-input").fill("Is the test green?");
		await page.keyboard.press("ControlOrMeta+Enter");
		const req = await sent;
		const payload = req.postDataJSON() as {
			ids: string[];
			viaParent?: boolean;
		};
		expect(payload.ids).toEqual([sub]);
		expect(payload.viaParent).toBe(true);
		const res = await req.response();
		expect(res?.status()).toBe(200);
		await expect(pageEl.locator(".receipt-line")).toBeVisible({
			timeout: 8000,
		});

		await pageEl.locator(".sub-crumbs button").click();
		await expect(page).toHaveURL(
			new RegExp(`#/a/${encodeURIComponent(auth)}$`),
		);
		await expect(page.locator(".d-session-head h1")).toContainText(
			"apparish-auth",
		);

		await toggle.click();
		await expect(page.locator(".tree [data-subagent]")).toHaveCount(0);
	});

	test("the parent's subagent card links to the subagent's page", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const auth = await agentId(request, "name=apparish-auth");
		await page.route("**/api/v1/agents/*/transcript", async (route) => {
			const upstream = await route.fetch();
			const data = await upstream.json();
			const kept = 1;
			await route.fulfill({
				response: upstream,
				json: {
					...data,
					events: data.events.slice(-kept),
					cursor: String(Number(data.cursor ?? 0) + data.events.length - kept),
				},
			});
		});
		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		await expect(page.locator(".d-session-head h1")).toBeVisible();
		await openChildFromCard(page, `${auth}/sub:a1explore`);
		await expect(
			page.locator(
				`[data-subagent-page="${auth}/sub:a1explore"] .sub-title h1`,
			),
		).toHaveText("Find other refresh callers");
	});

	test("a subagent that takes messages directly says so", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const { items } = await apiGet<{
			items: { id: string; subagents?: { total: number } }[];
		}>(
			request,
			"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
		);
		const parent = items.find((a) => a.subagents);
		test.skip(!parent, "the mock pool has no OpenCode agent on studio");
		const sub = `${parent!.id}/sub:ses_mockkid`;
		await page.goto(`/#/s/${encodeURIComponent(sub)}`);
		const pageEl = page.locator(`[data-subagent-page="${sub}"]`);
		await expect(pageEl.locator(".sub-note")).toHaveAttribute(
			"data-messaging",
			"direct",
		);
		await expect(pageEl).toContainText("Found the entry point.");
		const sent = page.waitForRequest((r) => r.url().endsWith("/api/v1/send"));
		await pageEl.locator(".composer-input").fill("look at src/");
		await page.keyboard.press("ControlOrMeta+Enter");
		const req = await sent;
		const payload = req.postDataJSON() as {
			ids: string[];
			viaParent?: boolean;
		};
		expect(payload).toMatchObject({ ids: [sub] });
		expect(payload.viaParent).toBeUndefined();
		expect((await req.response())?.status()).toBe(200);
	});

	test("federated messaging uses the capability reported by the owner", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const localParent = await agentId(request, "name=apparish-auth");
		const local = `${localParent}/sub:a2fix`;
		const remoteParent = `remote-peer/${localParent}`;
		const remote = `${remoteParent}/sub:a2fix`;
		const localId = encodeURIComponent(local);
		const remoteId = encodeURIComponent(remote);
		let finished = false;
		let useParent = false;
		await page.route(`**/api/v1/subagents/${remoteId}`, async (route) => {
			const response = await route.fetch({
				url: new URL(`/api/v1/subagents/${localId}`, route.request().url())
					.href,
			});
			await route.fulfill({
				response,
				json: {
					...(await response.json()),
					id: remote,
					parentId: remoteParent,
					state: finished ? "done" : "running",
					messaging: useParent
						? {
								mode: "parent",
								note: "Goes to the parent on the remote machine.",
							}
						: {
								mode: "direct",
								note: "Goes directly to this subagent on the remote machine.",
							},
				},
			});
		});
		await page.route(
			`**/api/v1/agents/${encodeURIComponent(remoteParent)}`,
			async (route) => {
				const response = await route.fetch({
					url: new URL(
						`/api/v1/agents/${encodeURIComponent(localParent)}`,
						route.request().url(),
					).href,
				});
				await route.fulfill({
					response,
					json: { ...(await response.json()), id: remoteParent },
				});
			},
		);
		await page.route(
			`**/api/v1/agents/${remoteId}/transcript**`,
			async (route) => {
				await route.fulfill({
					response: await route.fetch({
						url: route.request().url().replace(remoteId, localId),
					}),
				});
			},
		);
		await page.route(`**/api/v1/agents/${remoteId}/queue`, async (route) => {
			const response = await route.fetch({
				url: route.request().url().replace(remoteId, localId),
			});
			await route.fulfill({
				response,
				json: { ...(await response.json()), agentId: remote },
			});
		});
		await page.route("**/api/v1/send", async (route) => {
			const send = route.request().postDataJSON();
			expect(send.ids).toEqual([remote]);
			expect(send.viaParent).toBe(useParent || finished ? true : undefined);
			await route.fulfill({
				response: await route.fetch({
					postData: { ...send, ids: [local], viaParent: true },
				}),
			});
		});
		await page.goto(`/#/s/${remoteId}`);
		const view = page.locator("[data-subagent-page]");
		const input = view.getByRole("textbox", { name: "Message" });
		await expect(input).toHaveAccessibleDescription(
			"Goes directly to this subagent on the remote machine.",
		);
		const sent = page.waitForResponse((response) =>
			response.url().endsWith("/api/v1/send"),
		);
		await input.fill("Can you check the result?");
		await page.keyboard.press("ControlOrMeta+Enter");
		expect((await sent).ok()).toBe(true);
		useParent = true;
		await page.reload();
		await expect(input).toHaveAccessibleDescription(
			"Goes to the parent on the remote machine.",
		);
		const sentToParent = page.waitForResponse((response) =>
			response.url().endsWith("/api/v1/send"),
		);
		await input.fill("Can the parent check the result?");
		await page.keyboard.press("ControlOrMeta+Enter");
		expect((await sentToParent).ok()).toBe(true);
		useParent = false;
		finished = true;
		await page.reload();
		await expect(view.locator(".sub-note")).toHaveAttribute(
			"data-messaging",
			"parent",
		);
		await expect(view.locator(".sub-note")).toContainText("has finished");
		await expect(input).toHaveAccessibleDescription(
			/has finished.*parent agent/,
		);
		const finalSend = page.waitForResponse((r) =>
			r.url().endsWith("/api/v1/send"),
		);
		await input.fill("Please summarize the result.");
		await page.keyboard.press("ControlOrMeta+Enter");
		expect((await finalSend).ok()).toBe(true);
	});

	test("an agent with none shows no subagent disclosure or wording anywhere", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		await showFinished(page);
		const codex = await agentId(request, "name=codex@apparish");
		await openApparish(page);
		const auth = await agentId(request, "name=apparish-auth");
		await expect(page.locator(`[data-subs="${auth}"]`)).toBeVisible();
		await expect(page.locator(`[data-subs="${codex}"]`)).toHaveCount(0);
		await page.goto(`/#/a/${encodeURIComponent(codex)}`);
		await expect(page.locator(".session-header h1")).toHaveText(
			"codex@apparish",
		);
		await expect(page.locator(".session-header")).not.toContainText(
			/subagent/i,
		);
		await expect(page.locator(`[data-subs="${codex}"]`)).toHaveCount(0);
	});
});

test.describe("subagents (phone)", () => {
	test("send now targets the running child from the phone composer", async ({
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
		const parent = items.find((agent) => agent.subagents?.total);
		expect(parent).toBeDefined();
		const id = `${parent!.id}/sub:ses_mockkid`;
		await mockPost(request, "queue", {
			agent: id,
			items: [
				{
					body: "Private child input",
					state: "steering",
					priority: "urgent",
				},
			],
		});
		await page.goto(`/#/s/${encodeURIComponent(id)}`);
		const view = page.locator(`[data-subagent-page="${id}"]`);
		const queue = view.getByTestId("queue-strip");
		await queue.getByRole("button", { name: /Queued/ }).click();
		await expect(queue).toContainText("Private child input");
		await expect(queue).toContainText("Waiting for the next model call");
		await queue.getByRole("button", { name: /Cancel/ }).click();
		await expect(queue).toHaveCount(0);
		await expect(
			page.getByText("Message withdrawn").locator("xpath=ancestor::ol"),
		).toHaveAttribute("data-y-position", "top");
		await view.getByRole("radio", { name: "Send now" }).click();
		await view
			.getByRole("textbox", { name: "Message" })
			.fill("check this first");
		const sent = page.waitForRequest((req) =>
			req.url().endsWith("/api/v1/send"),
		);
		await view.getByRole("button", { name: "Send", exact: true }).click();
		expect((await sent).postDataJSON()).toMatchObject({
			ids: [id],
			priority: "urgent",
		});
	});

	test("finished subagents are hidden until Settings shows them", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		const auth = await agentId(request, "name=apparish-auth");
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		const section = page.locator(`[data-subs-section="${auth}"]`);
		const toggle = section.locator(".p-sa-toggle");
		await expect(toggle).toContainText("1 running subagent");
		await toggle.click();
		const rows = section.locator("[data-subagent]");
		await expect(rows).toHaveCount(1);
		await expect(
			rows.filter({ hasText: "Write the regression test" }),
		).toHaveCount(0);

		await page.goto("/#/settings");
		const sw = page.locator('[data-setting="show-finished-subagents"]');
		const box = sw.getByRole("checkbox", {
			name: "Show Idle and Finished Subagents",
		});
		await expect(sw).toBeVisible();
		await expect(box).not.toBeChecked();
		await sw.click();
		await expect(box).toBeChecked();

		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		const section2 = page.locator(`[data-subs-section="${auth}"]`).last();
		const toggle2 = section2.locator(".p-sa-toggle");
		await expect(toggle2).toContainText("4 subagents · 1 running");
		if ((await toggle2.getAttribute("aria-expanded")) !== "true")
			await toggle2.click();
		const done = section2
			.locator("[data-subagent]")
			.filter({ hasText: "Write the regression test" });
		await expect(done).toContainText(/Finished \d+[smhd] ago/);
		await expect(done).toHaveCSS("opacity", "0.6");
	});

	test("an agent whose subagents all stopped shows none by default (phone)", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		const lead = await agentId(request, "name=chat-blocks");
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(lead)}`);
		await expect(page.locator(".p-nav-title h1")).toHaveText("chat-blocks");
		await expect(page.locator(`[data-subs-section="${lead}"]`)).toHaveCount(0);

		await page.goto("/#/settings");
		const sw = page.locator('[data-setting="show-finished-subagents"]');
		await sw.click();
		await expect(
			sw.getByRole("checkbox", { name: "Show Idle and Finished Subagents" }),
		).toBeChecked();
		await page.goto(`/#/a/${encodeURIComponent(lead)}`);
		await expect(
			page
				.locator(`[data-subs-section="${lead}"]`)
				.last()
				.locator(".p-sa-toggle"),
		).toContainText("30 subagents");
	});

	test("the agent page's Subagents section pushes a subagent's page", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		const auth = await agentId(request, "name=apparish-auth");
		await showFinished(page);
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(auth)}`);
		await expect(page.locator(".p-nav-title h1")).toHaveText("apparish-auth");
		const section = page.locator(`[data-subs-section="${auth}"]`);
		await expect(section).toBeVisible();
		const toggle = section.locator(".p-sa-toggle");
		await expect(toggle).toContainText("4 subagents · 1 running");
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await expect(section.locator("[data-subagent]")).toHaveCount(0);

		await toggle.click();
		const rows = section.locator("[data-subagent]");
		await expect(rows).toHaveCount(4);
		await expect(rows.first()).toContainText("Find other refresh callers");

		await rows.filter({ hasText: "reviewer" }).click();
		const sub = `${auth}/sub:a4mate`;
		await expect(page).toHaveURL(new RegExp(`#/s/${encodeURIComponent(sub)}$`));
		await expect(page.locator(".p-nav-title h1").last()).toHaveText("reviewer");
		await expect(page.locator(".p-nav-sub").last()).toContainText("Idle");
		const view = page.locator(`[data-subagent-page="${sub}"]`);
		await expect(view).toContainText("Waiting for the next task.");
		await expect(view.locator(".sub-note")).toContainText(
			"Send via parent delivers it to apparish-auth",
		);
		await expect(
			view.getByRole("textbox", { name: "Message" }),
		).toHaveAccessibleDescription(
			/Send via parent delivers it to apparish-auth/,
		);

		await page.getByRole("button", { name: "Back" }).last().click();
		await expect(page).toHaveURL(
			new RegExp(`#/a/${encodeURIComponent(auth)}$`),
		);
		await expect(page.locator(".p-nav-title h1").last()).toHaveText(
			"apparish-auth",
		);
	});

	test("an agent with none has no Subagents bar, section or wording", async ({
		page,
		request,
	}) => {
		test.skip(!isPhone(), "phone only");
		const codex = await agentId(request, "name=codex@apparish");
		await ready(page);
		await page.goto(`/#/a/${encodeURIComponent(codex)}`);
		const header = page.locator(".p-agent-header").last();
		await expect(header.locator(".p-nav-title")).toContainText(
			"codex@apparish",
		);
		await expect(page.locator("[data-subs-section]")).toHaveCount(0);
		await expect(page.locator(".p-subs-bar")).toHaveCount(0);
		await expect(header).not.toContainText(/subagent/i);
	});
});
