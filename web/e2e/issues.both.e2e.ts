import type { APIRequestContext, Page } from "@playwright/test";
import { agentId, expect, localhostBase, ready, test } from "./fixtures.ts";
import { isPhone, mockPost, openAgent } from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

/**
 * Issue awareness (web/src/features/issues): desktop chip + sidebar row menu,
 * phone ••• menu + sheet + Home row, and gh failure messages (web/mock/issues.ts).
 */

const ghMode = (request: APIRequestContext, mode: string) =>
	mockPost(request, "issue", { mode });

async function openIssueFromPhoneMenu(page: Page) {
	await page
		.locator("ion-header.p-agent-header")
		.getByRole("button", { name: "More" })
		.click();
	await page.getByRole("menuitem", { name: "Issue #1378" }).click();
	await expect(page.getByRole("dialog", { name: "Issue #1378" })).toBeVisible();
	const s = page.getByTestId("issue-sheet");
	await expect(s.getByRole("heading", { level: 2 })).toHaveText("Issue #1378");
	return s;
}

test.describe("issue card", () => {
	test.afterEach(async ({ request }) => {
		await ghMode(request, "ok");
	});

	test("opens the issue card with metadata, labels, body, and link", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		if (phone) {
			await openAgent(page, request, "name=apparish-auth", { localhost: true });
			const head = page.locator("ion-header.p-agent-header");
			await expect(head.locator("h1")).toHaveText("apparish-auth");
			await expect(
				head.getByRole("button", { name: "Issue #1378" }),
			).toHaveCount(0);
			const s = await openIssueFromPhoneMenu(page);
			await expect(s.locator(".i-title a")).toHaveText(
				"#1378 Token refresh races with logout",
			);
			await expect(s.locator(".i-state")).toHaveText("Open");
			await expect(s.locator(".i-label")).toHaveText([
				"bug",
				"auth",
				"good first issue",
			]);
			await expect(s.locator(".i-assignees")).toHaveText(
				"Assigned to octo, mona",
			);
			await expect(
				s.locator(".i-body").getByRole("heading", { name: "Steps" }),
			).toBeVisible();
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
		const head = page.locator(".d-session-head");
		const chip = head.getByRole("button", { name: "Issue #1378" });
		await expect(chip).toHaveText("#1378");
		await chip.click();
		const card = page.getByRole("dialog", { name: "Issue #1378" });
		await expect(card).toBeVisible();
		await expect(card.locator(".i-title a")).toHaveText(
			"#1378 Token refresh races with logout",
		);
		await expect(card.locator(".i-title a")).toHaveAttribute(
			"href",
			"https://github.com/acme/apparish/issues/1378",
		);
		await expect(card.locator(".i-state")).toHaveText("Open");
		await expect(card.locator(".i-sub")).toContainText("Opened by reporter");
		await expect(
			card.getByRole("list", { name: "Labels" }).getByRole("listitem"),
		).toHaveText(["bug", "auth", "good first issue"]);
		await expect(card.locator(".i-assignees")).toHaveText(
			"Assigned to octo, mona",
		);
		const body = card.locator(".i-body");
		await expect(body.getByRole("heading", { name: "Steps" })).toBeVisible();
		await expect(body).toContainText("comes back to life");
		await expect(body.getByRole("listitem")).toHaveCount(3);
		await expect(body).toContainText("await refresh();");
		await expect(
			body.getByRole("link", { name: "auth notes" }),
		).toHaveAttribute("rel", /noopener/);
		await expect(card.locator(".i-more")).toBeVisible();
		await expect(card.locator(".i-source")).toHaveText("From the branch name");
		await expect(
			card.getByRole("link", { name: "Open on GitHub" }),
		).toHaveAttribute("href", "https://github.com/acme/apparish/issues/1378");
		expect(await contrastFailures(page, ".i-pop *")).toEqual([]);
		await page.keyboard.press("Escape");
		await expect(card).toBeHidden();
	});

	test("no issue: no chip", async ({ page, request }) => {
		test.skip(isPhone(), "desktop only");
		await openAgent(page, request, "name=codex@apparish branch=feat/billing", {
			ready: true,
		});
		await expect(page.locator(".d-session-head h1")).toHaveText(
			"codex@apparish",
		);
		await expect(page.locator(".i-chip")).toHaveCount(0);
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
			const row = page.locator(".p-row.is-agent", { hasText: "apparish-auth" });
			await expect(row.first().locator(".p-issue")).toHaveText("#1378");
			await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
			const s = await openIssueFromPhoneMenu(page);
			await expect(s).toContainText("Token refresh races with logout");
			return;
		}

		await ready(page);
		const apparish = page.locator('[data-node="m:studio/p:apparish"]');
		if ((await apparish.getAttribute("aria-expanded")) !== "true")
			await apparish.locator(".chev").click();
		const row = page.locator(`.tree [data-agent="${id}"]`);
		await expect(row.locator(".d-issue")).toHaveText("#1378");
		await expect(row).toHaveAttribute("aria-label", /issue #1378/);
		await row.click({ button: "right" });
		await page.getByRole("menuitem", { name: "Show issue #1378" }).click();
		await expect(page.locator(".d-session-head h1")).toHaveText(
			"apparish-auth",
		);
		await expect(
			page.getByRole("dialog", { name: "Issue #1378" }),
		).toContainText("Token refresh races with logout");
	});

	test("gh logged out or the issue missing: says why", async ({
		page,
		request,
	}) => {
		await ghMode(request, "logged_out");
		if (isPhone()) {
			await openAgent(page, request, "name=apparish-auth", { localhost: true });
			const s = await openIssueFromPhoneMenu(page);
			await expect(s).toContainText(
				"gh is not logged in on studio. Run gh auth login there.",
			);
			return;
		}

		await openAgent(page, request, "name=apparish-auth", { ready: true });
		await page
			.locator(".d-session-head")
			.getByRole("button", { name: "Issue #1378" })
			.click();
		const card = page.getByRole("dialog", { name: "Issue #1378" });
		await expect(card).toContainText(
			"gh is not logged in on studio. Run gh auth login there.",
		);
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
