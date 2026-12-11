import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import {
	agentId,
	expect,
	localhostBase,
	proveInSheet,
	resetPasskeys,
	test,
} from "./fixtures.ts";
import {
	allow409,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPasskey,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

async function openDesktopReview(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
) {
	const id = await agentId(request, "name=apparish-auth");
	await setupPasskey(page, request, context);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	await page
		.locator(".session-header")
		.getByRole("button", { name: /^PR #1402/ })
		.click();
	await page
		.getByRole("dialog", { name: "Pull request" })
		.getByRole("button", { name: "Review" })
		.click();
	const main = page.getByRole("main", { name: "Pull request review" });
	await expect(main.locator(".prv-title h2")).toContainText(
		"Fix the token refresh race",
	);
	return { id, main };
}

async function openPhoneReview(page: Page, request: APIRequestContext) {
	const id = await agentId(request, "name=apparish-auth");
	await resetPasskeys(request);
	await softAuthenticator(page);
	await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
	await page.getByRole("button", { name: /^Git: / }).click();
	const sheet = page.getByTestId("git-sheet");
	await sheet.getByRole("button", { name: /PR #1402/ }).click();
	await sheet.getByRole("button", { name: "Review" }).click();
	await expect(page.locator(".prv-phone .prv-title h2")).toContainText(
		"Fix the token refresh race",
	);
	await expect(page.getByRole("dialog", { name: "Git" })).toHaveCount(0);
	return id;
}

test.describe("PR review", () => {
	test.afterEach(async ({ request }) => {
		await restoreMock(request);
	});

	test("summary, checks, files with threads; comment, reply, resolve, review", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone) {
			test.slow(browserName === "webkit", "WebKit passkey + review flow");
			await openPhoneReview(page, request);
			const view = page.locator(".prv-phone");
			await expect(
				view.getByRole("region", { name: "Description" }),
			).toContainText("Two refreshes that start together raced");
			expect(await contrastFailures(page, ".prv-phone *")).toEqual([]);
			const tabs = view.getByRole("tablist", { name: "Review" });
			await tabs.getByRole("tab", { name: "Checks" }).click();
			await expect(view.locator(".g-check")).toHaveCount(3);
			await tabs.getByRole("tab", { name: "Files" }).click();
			await expect(view).toContainText("2 open threads");
			await view
				.getByRole("button", { name: /refresh\.ts/ })
				.first()
				.click();

			const file = page.locator(".prv-phone-file");
			const open = file
				.locator(".prv-at-line")
				.getByRole("region", { name: "Thread by reviewer", exact: true });
			await expect(open).toContainText("Use the mutex here too.");
			await file.getByRole("button", { name: "Comment on line 41" }).click();
			await file
				.getByRole("textbox", { name: "New comment" })
				.fill("Shorter, please.");
			await file.getByRole("button", { name: "Comment", exact: true }).click();
			await proveInSheet(page);
			await expectToast(page, "Comment added");
			await expect(
				file.getByRole("region", { name: "Thread by operator" }),
			).toContainText("Shorter, please.");
			await open.getByRole("button", { name: "Resolve" }).click();
			await expectToast(page, "Thread resolved");

			await page.getByRole("button", { name: "Back" }).last().click();
			await page
				.locator(".prv-phone:not(.prv-phone-file)")
				.getByRole("button", { name: "Submit review" })
				.click();
			const sheet = page.getByTestId("review-sheet");
			await expect(
				sheet.getByRole("radio", { name: /Approve/ }),
			).toBeDisabled();
			await sheet
				.getByLabel("Review summary")
				.fill("Good to go once CI passes.");
			await sheet.getByRole("button", { name: "Submit review" }).click();
			await expectToast(page, "Review submitted");
			const pr = page.locator(".prv-phone:not(.prv-phone-file)");
			await pr.getByRole("tab", { name: "Summary" }).click();
			await expect(pr.getByRole("region", { name: "Reviews" })).toContainText(
				"Good to go once CI passes.",
			);
			return;
		}

		const { id, main } = await openDesktopReview(page, request, context);
		expect(page.url()).toContain(`#/pr/${encodeURIComponent(id)}`);
		const tabs = main.getByRole("tablist", { name: "Review" });
		await expect(
			main.getByRole("region", { name: "Description" }),
		).toContainText("Two refreshes that start together raced");
		expect(await contrastFailures(page, ".prv-page *")).toEqual([]);
		await tabs.getByRole("tab", { name: /Checks/ }).click();
		await expect(main.locator(".g-check")).toHaveCount(3);
		await tabs.getByRole("tab", { name: /Files/ }).click();
		await expect(
			main.getByRole("list", { name: "Changed files" }).locator("li"),
		).toHaveCount(4);
		const refresh = main.getByRole("region", { name: "src/auth/refresh.ts" });
		const open = refresh
			.locator(".prv-at-line")
			.getByRole("region", { name: "Thread by reviewer", exact: true });
		await expect(open).toContainText("Use the mutex here too.");
		const row = refresh
			.locator(".ds-diff-cell.add", { hasText: "method" })
			.first();
		await row.hover();
		await row.getByRole("button", { name: "Comment on line 41" }).click();
		await refresh
			.getByRole("textbox", { name: "New comment" })
			.fill("Keep the method on one line.");
		await refresh.getByRole("button", { name: "Comment", exact: true }).click();
		await proveInSheet(page);
		await expectToast(page, "Comment added");
		await open.getByRole("button", { name: "Reply" }).click();
		await open
			.getByRole("textbox", { name: "Reply" })
			.fill("Done: it runs under the lock now.");
		await open.getByRole("button", { name: "Reply", exact: true }).click();
		await expectToast(page, "Reply added");
		await open.getByRole("button", { name: "Resolve" }).click();
		await expectToast(page, "Thread resolved");

		await main.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		await expect(form.getByRole("radio", { name: /Approve/ })).toBeDisabled();
		await form.getByLabel("Review summary").fill("Looks right to me.");
		await form.getByRole("button", { name: "Submit review" }).click();
		await expectToast(page, "Review submitted");
		await tabs.getByRole("tab", { name: /Summary/ }).click();
		await expect(main.getByRole("region", { name: "Reviews" })).toContainText(
			"Looks right to me.",
		);
	});

	test("no PR state (phone) or refused write + request changes (desktop)", async ({
		page,
		request,
		context,
		errors,
	}) => {
		if (isPhone()) {
			const id = await agentId(request, "name=apparish-auth");
			await mockPost(request, "git", {
				agent: "apparish-auth",
				set: { pr: null },
			});
			await page.goto(`${localhostBase()}/#/pr/${encodeURIComponent(id)}`);
			await expect(page.getByText("No PR for this branch.")).toBeVisible();
			return;
		}
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { ownPr: false },
			fail: {
				op: "comment",
				message: "Validation Failed: line must be part of the diff",
			},
		});
		const { main } = await openDesktopReview(page, request, context);
		await main.getByRole("tab", { name: /Files/ }).click();
		const refresh = main.getByRole("region", { name: "src/auth/refresh.ts" });
		const row = refresh
			.locator(".ds-diff-cell.del", { hasText: "await fetch" })
			.first();
		await row.hover();
		await row.getByRole("button", { name: "Comment on old line 39" }).click();
		await refresh
			.getByRole("textbox", { name: "New comment" })
			.fill("Why move this?");
		await refresh.getByRole("button", { name: "Comment", exact: true }).click();
		await proveInSheet(page);
		await expectToast(page, "line must be part of the diff");
		await expect(
			refresh.getByRole("textbox", { name: "New comment" }),
		).toHaveValue("Why move this?");
		await main.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		await form.getByRole("radio", { name: /Request changes/ }).check();
		await form.getByLabel("Review summary").fill("Keep the old order.");
		await form.getByRole("button", { name: "Submit review" }).click();
		await expectToast(page, "Changes requested");
		allow409(errors);
	});

	test("verdict preserves draft on head change and review progress survives reload", async ({
		page,
		request,
		context,
		errors,
	}) => {
		const phone = isPhone();
		const id = await agentId(request, "name=apparish-auth");
		if (phone) {
			await page.goto(`/#/pr/${encodeURIComponent(id)}?t=files`);
			await page
				.getByRole("button", { name: "Next unresolved thread" })
				.click();
			const file = page.locator(".prv-phone-file:visible").last();
			await file.getByRole("button", { name: "Mark reviewed" }).click();
			await file.getByRole("button", { name: "Next unreviewed file" }).click();
			await expect(page).toHaveURL(/refresh\.test\.ts/);
			await page.goBack();
			await page
				.locator(".prv-phone:not(.prv-phone-file):visible")
				.last()
				.getByRole("button", { name: /refresh\.ts/ })
				.first()
				.click();
			await expect(
				file.getByRole("button", { name: "Reviewed", exact: true }),
			).toHaveAttribute("aria-pressed", "true");
			return;
		}
		const { main } = await openDesktopReview(page, request, context);
		await main.getByRole("tab", { name: /Files/ }).click();
		await main.getByRole("button", { name: "Next unresolved thread" }).click();
		const refresh = main.getByRole("region", { name: "src/auth/refresh.ts" });
		await refresh.getByRole("button", { name: "Mark reviewed" }).click();
		const add = refresh.getByRole("button", {
			name: "Comment on line 41",
			exact: true,
		});
		await add.hover();
		await add.click();
		await refresh
			.getByRole("textbox", { name: "New comment" })
			.fill("Saved inline text");
		await main.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		const summary = form.getByLabel("Review summary");
		await summary.fill("Please keep the new test.");
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { head: "a".repeat(40) },
		});
		const submit = form.getByRole("button", { name: "Submit review" });
		await submit.click();
		await proveInSheet(page);
		await expect(form.getByRole("alert")).toContainText(
			"The pull request changed",
		);
		await expect(submit).toBeDisabled();
		await form.getByRole("button", { name: "Cancel" }).click();
		await page.reload();
		await expect(
			refresh.getByRole("button", { name: "Reviewed", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await expect(
			refresh.getByRole("textbox", { name: "New comment" }),
		).toHaveValue("Saved inline text");
		await main.getByRole("button", { name: "Submit review" }).click();
		await expect(summary).toHaveValue("Please keep the new test.");
		await form
			.getByRole("button", { name: "Use draft on this revision" })
			.click();
		await submit.click();
		await expectToast(page, "Review submitted");
		allow409(errors);
	});
});
