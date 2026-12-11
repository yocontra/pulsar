import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, localhostBase, ready, test } from "./fixtures.ts";
import { isPhone, mockPost, openAgent } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

const ghMode = (request: APIRequestContext, mode: string) =>
	mockPost(request, "issue", { mode });

async function openIssueFromPhoneMenu(page: Page) {
	await page
		.locator("ion-header.p-agent-header")
		.getByRole("button", { name: "More" })
		.click();
	await page.getByRole("menuitem", { name: "Issue #1378" }).click();
	const s = page.getByTestId("issue-sheet");
	await expect(s.getByRole("heading", { level: 2 })).toHaveText("Issue #1378");
	return s;
}

test.describe("issue card", () => {
	test.afterEach(({ request }) => ghMode(request, "ok"));

	test("opens the issue card with metadata, labels, body, and link", async ({
		page,
		request,
	}) => {
		if (isPhone()) {
			await openAgent(page, request, "name=apparish-auth", { localhost: true });
			const s = await openIssueFromPhoneMenu(page);
			await expect(s.locator(".i-title a")).toHaveText(
				"#1378 Token refresh races with logout",
			);
			await expect(s.locator(".i-label")).toHaveText([
				"bug",
				"auth",
				"good first issue",
			]);
			await expect(
				s.getByRole("link", { name: "Open on GitHub" }),
			).toBeVisible();
			expect(
				await contrastFailures(
					page,
					'[data-testid="issue-sheet"] .p-sheet-frame *',
				),
			).toEqual([]);
			await s.getByRole("button", { name: "Close" }).click();
			await expect(
				page.getByRole("dialog", { name: "Issue #1378" }),
			).toHaveCount(0);
			return;
		}
		await openAgent(page, request, "name=apparish-auth", { ready: true });
		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Issue #1378" })
			.click();
		const card = page.getByRole("dialog", { name: "Issue #1378" });
		await expect(card.locator(".i-title a")).toHaveAttribute(
			"href",
			"https://github.com/acme/apparish/issues/1378",
		);
		await expect(card.locator(".i-state")).toHaveText("Open");
		await expect(
			card.getByRole("list", { name: "Labels" }).getByRole("listitem"),
		).toHaveText(["bug", "auth", "good first issue"]);
		await expect(card.locator(".i-assignees")).toHaveText(
			"Assigned to octo, mona",
		);
		await expect(card.locator(".i-body")).toContainText("await refresh();");
		expect(await contrastFailures(page, ".i-pop *")).toEqual([]);
		await page.keyboard.press("Escape");
		await expect(card).toBeHidden();
	});

	test("the agent list row shows the issue and opens the card", async ({
		page,
		request,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		if (isPhone()) {
			await page.goto(`${localhostBase()}/`);
			await page.locator('[data-tree-node="m:studio"]').first().waitFor();
			const project = page.locator(
				'[data-tree-node="m:studio/p:apparish"] ion-item',
			);
			if (!(await project.isVisible()))
				await page
					.locator('[data-tree-node="m:studio"] ion-item')
					.first()
					.click();
			await project.click();
			await expect(
				page
					.locator(".p-row.is-agent", { hasText: "apparish-auth" })
					.first()
					.locator(".p-issue"),
			).toHaveText("#1378");
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			await expect(await openIssueFromPhoneMenu(page)).toContainText(
				"Token refresh races with logout",
			);
			return;
		}
		await ready(page);
		const apparish = page.locator('[data-node="m:studio/p:apparish"]');
		if ((await apparish.getAttribute("aria-expanded")) !== "true")
			await apparish.locator(".chev").click();
		const row = page.locator(`.tree [data-agent="${id}"]`);
		await expect(row.locator(".d-issue")).toHaveText("#1378");
		await row.click({ button: "right" });
		await page.getByRole("menuitem", { name: "Show issue #1378" }).click();
		await expect(
			page.getByRole("dialog", { name: "Issue #1378" }),
		).toContainText("Token refresh races with logout");
	});

	test("gh logged out or missing issue says why", async ({ page, request }) => {
		await ghMode(request, "logged_out");
		if (isPhone()) {
			await openAgent(page, request, "name=apparish-auth", { localhost: true });
			await expect(await openIssueFromPhoneMenu(page)).toContainText(
				"gh is not logged in on studio. Run gh auth login there.",
			);
			return;
		}
		await openAgent(page, request, "name=apparish-auth", { ready: true });
		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Issue #1378" })
			.click();
		await expect(
			page.getByRole("dialog", { name: "Issue #1378" }),
		).toContainText("gh is not logged in on studio. Run gh auth login there.");
		await page.keyboard.press("Escape");
		await ghMode(request, "not_found");
		await page.reload();
		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Issue #1378" })
			.click();
		await expect(
			page.getByRole("dialog", { name: "Issue #1378" }),
		).toContainText("#1378 wasn't found in this repo.");
	});
});
