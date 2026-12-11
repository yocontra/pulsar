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

async function openReview(
	page: Page,
	request: APIRequestContext,
	context: BrowserContext,
) {
	const [id, phone] = [await agentId(request, "name=apparish-auth"), isPhone()];
	if (phone) {
		await resetPasskeys(request);
		await softAuthenticator(page);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(id)}`);
		await page.getByRole("button", { name: /^Git: / }).click();
		const sheet = page.getByTestId("git-sheet");
		await sheet.getByRole("button", { name: /PR #1402/ }).click();
		await sheet.getByRole("button", { name: "Review" }).click();
		const view = page.locator(".prv-phone");
		await expect(view.locator(".prv-title h2")).toContainText(
			"Fix the token refresh race",
		);
		return { id, view };
	}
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
	const view = page.getByRole("main", { name: "Pull request review" });
	await expect(view.locator(".prv-title h2")).toContainText(
		"Fix the token refresh race",
	);
	return { id, view };
}

test.describe("PR review", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("summary, checks, files, comments, reply/resolve, and review submit", async ({
		page,
		request,
		context,
		browserName,
	}) => {
		const phone = isPhone();
		if (phone)
			test.slow(browserName === "webkit", "WebKit passkey + review flow");
		const { id, view } = await openReview(page, request, context);
		if (!phone) expect(page.url()).toContain(`#/pr/${encodeURIComponent(id)}`);
		await expect(
			view.getByRole("region", { name: "Description" }),
		).toContainText("Two refreshes that start together raced");
		expect(
			await contrastFailures(page, phone ? ".prv-phone *" : ".prv-page *"),
		).toEqual([]);
		const tabs = view.getByRole("tablist", { name: "Review" });
		await tabs.getByRole("tab", { name: /^Checks/ }).click();
		await expect(view.locator(".g-check")).toHaveCount(3);
		await tabs.getByRole("tab", { name: /^Files/ }).click();

		if (phone) {
			await view
				.getByRole("button", { name: /refresh\.ts/ })
				.first()
				.click();
			const file = page.locator(".prv-phone-file");
			const thread = file
				.locator(".prv-at-line")
				.getByRole("region", { name: "Thread by reviewer", exact: true });
			await expect(thread).toContainText("Use the mutex here too.");
			await file.getByRole("button", { name: "Comment on line 41" }).click();
			await file
				.getByRole("textbox", { name: "New comment" })
				.fill("Shorter, please.");
			await file.getByRole("button", { name: "Comment", exact: true }).click();
			await proveInSheet(page);
			await expectToast(page, "Comment added");
			await thread.getByRole("button", { name: "Resolve" }).click();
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
			return;
		}

		await expect(
			view.getByRole("list", { name: "Changed files" }).locator("li"),
		).toHaveCount(4);
		const refresh = view.getByRole("region", { name: "src/auth/refresh.ts" });
		const thread = refresh
			.locator(".prv-at-line")
			.getByRole("region", { name: "Thread by reviewer", exact: true });
		await expect(thread).toContainText("Use the mutex here too.");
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
		await thread.getByRole("button", { name: "Reply" }).click();
		await thread
			.getByRole("textbox", { name: "Reply" })
			.fill("Done: it runs under the lock now.");
		await thread.getByRole("button", { name: "Reply", exact: true }).click();
		await expectToast(page, "Reply added");
		await thread.getByRole("button", { name: "Resolve" }).click();
		await expectToast(page, "Thread resolved");

		await view.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		await expect(form.getByRole("radio", { name: /Approve/ })).toBeDisabled();
		await form.getByLabel("Review summary").fill("Looks right to me.");
		await form.getByRole("button", { name: "Submit review" }).click();
		await expectToast(page, "Review submitted");
		await tabs.getByRole("tab", { name: /Summary/ }).click();
		await expect(view.getByRole("region", { name: "Reviews" })).toContainText(
			"Looks right to me.",
		);
	});

	test("no PR state (phone) or validation error, head-change draft, and reload progress (desktop)", async ({
		page,
		request,
		context,
		errors,
	}) => {
		const id = await agentId(request, "name=apparish-auth");
		if (isPhone()) {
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
		const { view } = await openReview(page, request, context);
		await view.getByRole("tab", { name: /Files/ }).click();
		const refresh = view.getByRole("region", { name: "src/auth/refresh.ts" });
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

		await view.getByRole("button", { name: "Next unresolved thread" }).click();
		await refresh.getByRole("button", { name: "Mark reviewed" }).click();
		await view.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		await form.getByRole("radio", { name: /Request changes/ }).check();
		await form.getByLabel("Review summary").fill("Please keep the new test.");
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { head: "a".repeat(40) },
		});
		const submit = form.getByRole("button", { name: "Submit review" });
		await submit.click();
		await expect(form.getByRole("alert")).toContainText(
			"The pull request changed",
		);
		await form.getByRole("button", { name: "Cancel" }).click();
		await page.reload();
		await expect(
			refresh.getByRole("button", { name: "Reviewed", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await view.getByRole("button", { name: "Submit review" }).click();
		await expect(form.getByLabel("Review summary")).toHaveValue(
			"Please keep the new test.",
		);
		await form
			.getByRole("button", { name: "Use draft on this revision" })
			.click();
		await submit.click();
		await expectToast(page, "Review submitted");
		allow409(errors);
	});
});
