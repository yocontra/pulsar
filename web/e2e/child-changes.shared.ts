import type { APIRequestContext } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { apiGet, isPhone } from "./helpers.ts";

async function openCodeChild(request: APIRequestContext) {
	const { items } = await apiGet<{
		items: { id: string; subagents?: { total: number } }[];
	}>(
		request,
		"/api/v1/agents?selector=harness=opencode%20machine=studio&limit=50",
	);
	return `${items.find((agent) => agent.subagents?.total)!.id}/sub:ses_mockkid`;
}

export function childChangesTest(phoneOverride?: boolean) {
	test("review lines keep explicit child route in separate worktree", async ({
		page,
		request,
	}) => {
		const [phone, id] = [
			phoneOverride ?? isPhone(),
			await openCodeChild(request),
		];
		let dual = true;
		await page.route("**/api/v1/subagents/**", async (route) => {
			const response = await route.fetch();
			const sub = await response.json();
			if (sub.id !== id) return route.fulfill({ response });
			return route.fulfill({
				response,
				json: {
					...sub,
					state: "running",
					finishedAt: null,
					parentMessageRecipient: dual ? "native-child" : undefined,
					messaging: { mode: "direct", note: "Private child chat." },
				},
			});
		});
		await page.goto(`/#/s/${encodeURIComponent(id)}`);
		const chat = page.locator(`[data-subagent-page="${id}"]:visible`);
		const [select, input] = [
			chat.getByRole("combobox", { name: "Message route" }),
			chat.getByRole("textbox", { name: "Message", exact: true }),
		];
		await expect(select).toHaveValue("direct");
		await input.fill("Private child draft");
		await select.selectOption("parent");
		await input.fill("Parent draft");
		await page
			.getByRole("button", { name: /^Changes/ })
			.filter({ visible: true })
			.first()
			.click();
		if (phone)
			await page
				.locator(".cv-phone:visible")
				.getByRole("button", { name: /refresh.ts/ })
				.click();
		await page
			.locator(".cv-diff:visible")
			.getByRole("button", { name: "Review new line 1" })
			.first()
			.click();
		await page
			.getByRole("button", { name: "Add to chat" })
			.filter({ visible: true })
			.last()
			.click();
		await expect(select).toHaveValue("parent");
		await expect(input).toHaveValue(/^Parent draft\n\nsrc\/auth\//);
		const quoted = await input.inputValue();

		dual = false;
		await page.reload();
		await expect(select).toHaveCount(0);
		await expect(input).toHaveValue("Private child draft");
		dual = true;
		await page.reload();
		await expect(select).toHaveValue("parent");
		await expect(input).toHaveValue(quoted);

		const sent = page.waitForRequest(
			(req) =>
				req.method() === "POST" &&
				new URL(req.url()).pathname === "/api/v1/send",
		);
		await chat.getByRole("button", { name: "Send", exact: true }).click();
		expect((await sent).postDataJSON()).toMatchObject({
			ids: [id],
			viaParent: true,
			body: quoted.trim(),
		});
	});

	test("child changes use recorded edits and pagination cursor across reload", async ({
		page,
		request,
	}) => {
		const [phone, child] = [
			phoneOverride ?? isPhone(),
			await openCodeChild(request),
		];
		const address = encodeURIComponent(child);
		await page.addInitScript(() => {
			localStorage.setItem("pulsar.changes.open", "0");
			localStorage.setItem("pulsar.changes.mode", "base");
		});
		const requests: string[] = [];
		page.on("request", (req) => {
			if (
				req.url().includes("/changes?") ||
				req.url().includes("/changes/file?")
			)
				requests.push(req.url());
		});
		await page.goto(`/#/s/${address}`);
		await page
			.getByRole("button", { name: /^Changes/ })
			.last()
			.click();
		const panel = phone
			? page.locator(".cv-phone:visible")
			: page.getByRole("complementary", { name: "Changes" });
		await expect(
			panel.getByRole("radiogroup", { name: "Compare" }),
		).toHaveCount(0);
		if (phone) await panel.getByRole("button", { name: /refresh.ts/ }).click();
		await expect(page.locator(".cv-diff:visible")).toContainText(
			"return childResult;",
		);
		await page.getByRole("button", { name: "Review new line 1" }).click();
		await page.getByRole("button", { name: "Add to chat" }).click();
		await expect(
			page.locator(`[data-subagent-page="${child}"] .composer-input:visible`),
		).toHaveValue(/return childResult;/);
		expect(
			requests
				.filter((u) => u.includes(`/agents/${address}/changes`))
				.every((u) => new URL(u).searchParams.get("mode") === "worktree"),
		).toBe(true);

		const clean = `${await agentId(request, "name=apparish-auth")}/sub:a1explore`;
		await page.goto(`/#/s/${encodeURIComponent(clean)}`);
		await expect(page.locator(`[data-subagent-page="${clean}"]`)).toBeVisible();
		await expect(page.getByRole("button", { name: /^Changes/ })).toHaveCount(0);

		const older = "first+page";
		await page.route(
			(u) =>
				decodeURIComponent(u.pathname).startsWith(
					`/api/v1/agents/${child}/changes`,
				),
			async (route) => {
				const url = new URL(route.request().url());
				const cursor = url.searchParams.get("cursor");
				const [response, data] = [
					await route.fetch(),
					await (await route.fetch()).json(),
				];
				if (url.pathname.endsWith("/file"))
					return route.fulfill({
						response,
						json: {
							...data,
							cursor: cursor ?? undefined,
							patch: data.patch.replace(
								"return childResult;",
								"return firstWindow;",
							),
						},
					});
				return route.fulfill({
					response,
					json: cursor
						? { ...data, cursor }
						: {
								...data,
								files: [],
								total: 0,
								hasChanges: false,
								changesHistoryIncomplete: true,
								nextCursor: older,
							},
				});
			},
		);
		await page.goto(`/#/s/${address}`);
		await page.getByRole("button", { name: /^Changes/ }).click();
		await page
			.getByRole("button", { name: "Earlier edits", exact: true })
			.filter({ visible: true })
			.last()
			.click();
		await page
			.getByRole("list", { name: "Changed files" })
			.getByRole("button", { name: /refresh\.ts/ })
			.click();
		await expect(page.locator(".cv-diff:visible")).toContainText(
			"return firstWindow;",
		);
		await page.reload();
		await expect(page.locator(".cv-diff:visible")).toContainText(
			"return firstWindow;",
		);
	});
}
