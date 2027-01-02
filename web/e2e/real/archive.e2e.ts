import { apiGet } from "../helpers.ts";
import { describe, expect, test } from "./fixtures.ts";

describe("saved conversations @real", { tags: ["phone"] }, () => {
	test("a saved conversation reopens after its agent closes, with Find and Files @real", async ({
		browser,
		screen,
		request,
		services,
	}) => {
		const fixture = `${services.real.controlUrl}/archive-fixture`;
		const created = await request.post(fixture);
		expect(created).toBeOK();
		const { id, marker } = (await created.json()) as {
			id: string;
			marker: string;
		};
		const route = `/#/a/${encodeURIComponent(id)}`;
		await browser.goto(route);
		const header = browser
			.locator(".session-header h1, .p-agent-header")
			.last();
		await expect(header).toContainText("archive-reader");
		await expect(screen.getByText(marker)).toBeVisible();
		await expect(browser.locator(".composer-input")).toBeVisible();

		await browser.goto("about:blank");
		expect(await request.delete(fixture)).toBeOK();
		await expect
			.poll(
				async () =>
					(
						await apiGet<{ archived: boolean }>(
							request,
							`/api/v1/agents/${encodeURIComponent(id)}`,
						)
					).archived,
			)
			.toBe(true);
		await browser.goto(route);
		await expect(header).toContainText("archive-reader");
		await expect(screen.getByText(marker)).toBeVisible();
		await expect(
			screen.getByText("Saved conversation · Session closed"),
		).toBeVisible();
		await expect(browser.locator(".composer-input")).toHaveCount(0);
		await expect(screen.getByRole("button", { name: "Send" })).toHaveCount(0);

		const more = screen.getByRole("button", { name: "More actions" });
		if (await more.isVisible()) {
			await more.click();
			await expect(
				screen.getByRole("menuitem", { name: "Hand off" }),
			).toBeVisible();
			await expect(
				screen.getByRole("menuitem", { name: "Archive" }),
			).toHaveCount(0);
			await browser.keyboard.press("Escape");
		}

		const find = screen.getByRole("button", { name: "Find in messages" });
		const files = screen.getByRole("button", { name: "Files" });
		await expect(files).toBeVisible();
		await find.click();
		const bar = browser.locator(
			'[role="search"][aria-label="Find in messages"]',
		);
		await bar.getByRole("searchbox").fill("conversation after");
		await expect(bar).toContainText("1 of 1");
		await expect(browser.locator("[data-find-current]")).toContainText(marker);

		const child = `${id}/sub:a0demo0subagent`;
		await browser
			.locator(
				`[data-subs-section="${id}"] summary, [data-subs-section="${id}"] .p-sa-toggle`,
			)
			.first()
			.click();
		await browser
			.locator(`[data-subs-section="${id}"] [data-subagent="${child}"]`)
			.first()
			.click();
		const transcript = browser.locator(`[data-subagent-page="${child}"]`);
		await expect(transcript).toContainText(
			"Only the saved child has this message.",
		);
		await expect(
			browser.locator(`[data-subagent-page="${child}"] .composer-input`),
		).toHaveCount(0);

		await files.click();
		await expect(browser).toHaveURL(/#\/file\//);
	});
});
