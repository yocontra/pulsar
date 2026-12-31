import type { Page } from "@playwright/test";
import { agentId, expect, test } from "./fixtures.ts";
import { expectToast, withMockSession } from "./helpers.ts";

/** One shared agent. The mock has no shareable session, so the test answers. */
async function openShare(page: Page, request: Parameters<typeof agentId>[0]) {
	const id = await agentId(request, "name=apparish-auth");
	const state = { fail: false, links: [] as object[] };
	const posts: object[] = [];
	await page.addInitScript(() => {
		const w = window as unknown as { __streams: EventSource[] };
		w.__streams = [];
		const Real = window.EventSource;
		window.EventSource = class extends Real {
			constructor(url: string | URL, init?: EventSourceInit) {
				super(url, init);
				w.__streams.push(this);
			}
		};
	});
	await page.route("**/api/v1/hello", async (route) => {
		const res = await route.fetch();
		const hello = await res.json();
		await route.fulfill({
			response: res,
			json: { ...hello, features: [...hello.features, "session-sharing"] },
		});
	});
	await page.route(/\/agents\/[^/]+\/sharing(\/|$)/, async (route) => {
		const path = new URL(route.request().url()).pathname.split("/sharing")[1];
		if (route.request().method() === "POST") {
			posts.push(route.request().postDataJSON());
			state.links.push({ id: "link-1", role: "viewer", uses: 0 });
			return route.fulfill({
				json: { link: state.links[0], token: "secret-token" },
			});
		}
		if (!path)
			return route.fulfill({
				json: { available: true, shared: true, revision: 1 },
			});
		if (path === "/presence")
			return route.fulfill({
				json: { viewers: [{ login: "ana@example.com", name: "Ana" }] },
			});
		if (state.fail) return route.fulfill({ status: 500, body: "{}" });
		if (path === "/grants")
			return route.fulfill({
				json: { items: [{ principal: "bo@example.com", role: "editor" }] },
			});
		return route.fulfill({
			json: { items: path === "/links" ? state.links : [] },
		});
	});
	return { id, state, posts };
}

const openDialog = async (page: Page, id: string) => {
	await page.evaluate(
		(h) => (location.hash = h),
		`#/a/${encodeURIComponent(id)}`,
	);
	await page.getByRole("button", { name: /^Shared \(/ }).click();
	return page.getByRole("dialog", { name: /^Share / });
};

test("a share link needs a valid use limit, and a failed copy is not a success", async ({
	page,
	request,
}) => {
	const { id, posts } = await openShare(page, request);
	await page.addInitScript(() =>
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: () => Promise.reject(new Error("denied")) },
		}),
	);
	await withMockSession(page, request);
	const dialog = await openDialog(page, id);
	const uses = dialog.getByLabel("Max uses");
	const create = dialog.getByRole("button", { name: "Create link" });
	for (const bad of ["0", "-1", "1.5"]) {
		await uses.fill(bad);
		await create.click();
		await expect(dialog.getByRole("alert")).toContainText("whole number");
	}
	// Text that is not a number has no value, only the browser's bad-input flag.
	await uses.fill("");
	await uses.pressSequentially("1e");
	await create.click();
	await expect(dialog.getByRole("alert")).toContainText("whole number");
	expect(posts).toEqual([]);
	await uses.fill("3");
	await create.click();
	await expect(dialog.getByText("secret-token")).toBeVisible();
	await uses.fill("");
	await create.click();
	await expect.poll(() => posts.length).toBe(2);
	expect(posts).toEqual([{ role: "viewer", maxUses: 3 }, { role: "viewer" }]);

	await expectToast(page, "Share link created");
	await dialog.getByRole("button", { name: "Copy", exact: true }).click();
	await expect(page.locator(".toast")).toHaveText(
		"Couldn't copy to the clipboard.",
	);
	// A false success comes a moment after the warning. Do not retry the check:
	// a toast goes away by itself.
	await page.waitForTimeout(500);
	expect(
		await page
			.locator("[data-sonner-toast]")
			.filter({ hasText: "Token copied" })
			.count(),
	).toBe(0);
});

test("a failed load is not shown as nobody has access", async ({
	page,
	request,
	errors,
}) => {
	const { id, state } = await openShare(page, request);
	state.fail = true;
	await withMockSession(page, request);
	const dialog = await openDialog(page, id);
	const retry = dialog.getByRole("button", { name: "Try again" });
	await expect(retry).toBeVisible();
	await expect(dialog.getByText("No explicit user grants.")).toHaveCount(0);
	await expect(dialog.getByText("No share links created.")).toHaveCount(0);
	state.fail = false;
	await retry.click();
	await expect(dialog.getByText("bo@example.com")).toBeVisible();
	await expect(dialog.getByText("No share links created.")).toBeVisible();
	await expect(retry).toHaveCount(0);
	// A later failure keeps the lists that loaded.
	state.fail = true;
	await dialog.getByRole("button", { name: "Create link" }).click();
	await expect(retry).toBeVisible();
	await expect(dialog.getByText("bo@example.com")).toBeVisible();
	const rest = errors.filter((e) => !/status of 500/.test(e));
	errors.splice(0, errors.length, ...rest);
});

test("the viewer count ignores viewers of a subagent session", async ({
	page,
	request,
}) => {
	const { id } = await openShare(page, request);
	await withMockSession(page, request);
	await page.evaluate(
		(h) => (location.hash = h),
		`#/a/${encodeURIComponent(id)}`,
	);
	const chip = page.getByTestId("presence-chip").first();
	await expect(chip).toHaveText("1 here");
	const send = (session: string, count: number) =>
		page.evaluate(
			([session, count]) => {
				const data = JSON.stringify({
					session,
					viewers: Array.from({ length: count as number }, (_, i) => ({
						login: `v${i}`,
						name: `V${i}`,
					})),
				});
				const w = window as unknown as { __streams: EventSource[] };
				for (const s of w.__streams)
					s.dispatchEvent(new MessageEvent("presence", { data }));
			},
			[session, count] as const,
		);
	await send(id, 2);
	await expect(chip).toHaveText("2 here");
	await send(`${id}/sub:abc`, 5);
	await send(`studio/${id}`, 3);
	await expect(chip).toHaveText("3 here");
	await send(`${id}/sub:abc`, 5);
	await page.waitForTimeout(100);
	await expect(chip).toHaveText("3 here");
});
