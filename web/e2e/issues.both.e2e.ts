import type { APIRequestContext, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	openHeaderDetails,
	test,
} from "./fixtures.ts";
import { isPhone, mockPost, openAgent } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const ghMode = (request: APIRequestContext, mode: string) =>
	mockPost(request, "issue", { mode });

async function openIssue(page: Page) {
	if (isPhone()) {
		await page
			.locator("ion-header.p-agent-header")
			.getByRole("button", { name: "More" })
			.click();
		await page.getByRole("menuitem", { name: "Project…" }).click();
		await page.getByRole("menuitem", { name: "Issue #1378" }).click();
		return page.getByTestId("issue-sheet");
	}
	await openHeaderDetails(page);
	await page
		.locator(".d-session-head")
		.getByRole("button", { name: "Issue #1378" })
		.click();
	return page.getByRole("dialog", { name: "Issue #1378" });
}

test.describe("issue card", () => {
	test.afterEach(({ request }) => ghMode(request, "ok"));

	test("opens issue card, shows tree/row badge, and explains gh errors", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		await openAgent(page, request, "name=apparish-auth", {
			ready: !phone,
			localhost: phone,
		});
		const card = await openIssue(page);
		await expect(card.locator(".i-title a")).toHaveText(
			"#1378 Token refresh races with logout",
		);
		await expect(card.locator(".i-body")).toContainText("await refresh();");
		expect(
			await contrastFailures(
				page,
				phone ? '[data-testid="issue-sheet"] .p-sheet-frame *' : ".i-pop *",
			),
		).toEqual([]);
		if (phone) await card.getByRole("button", { name: "Close" }).click();
		else await page.keyboard.press("Escape");

		const id = await agentId(request, "name=apparish-auth");
		await page.goto(`${phone ? localhostBase() : ""}/`);
		if (phone) {
			await page.getByRole("button", { name: "Search agents" }).click();
			await page.getByLabel("Search agents and messages").fill("apparish-auth");
			const tile = page
				.getByTestId("wall-tile")
				.filter({ hasText: "apparish-auth" })
				.first();
			await expect(tile).toBeVisible();
			await tile.click();
			await page
				.locator("ion-header.p-agent-header")
				.getByRole("button", { name: "More" })
				.click();
			await page.getByRole("menuitem", { name: "Project…" }).click();
			await expect(
				page.getByRole("menuitem", { name: "Issue #1378" }),
			).toBeVisible();
			await page.keyboard.press("Escape");
		} else {
			const apparish = page.locator('[data-node="m:studio/p:apparish"]');
			if ((await apparish.getAttribute("aria-expanded")) !== "true")
				await apparish.locator(".chev").click();
			await expect(
				page.locator(`.tree [data-agent="${id}"] .d-issue`),
			).toHaveText("#1378");
		}

		await ghMode(request, "logged_out");
		await openAgent(page, request, "name=apparish-auth", {
			ready: !phone,
			localhost: phone,
		});
		await expect(await openIssue(page)).toContainText(
			"gh is not logged in on studio. Run gh auth login there.",
		);
	});
});
