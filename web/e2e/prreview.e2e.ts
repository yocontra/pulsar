import type { Browser } from "@e2e-dev/web";
import type { APIRequest, Screen } from "e2e";
import {
	agentId,
	describe,
	expect,
	localhostBase,
	openHeaderDetails,
	proveInSheet,
	test,
} from "./fixtures.ts";
import {
	allow409,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPlatformPasskey,
} from "./helpers.ts";

async function openReview(
	browser: Browser,
	screen: Screen,
	request: APIRequest,
	baseUrl: string,
) {
	const id = await agentId(request, "name=apparish-auth");
	await setupPlatformPasskey(browser, request, baseUrl);
	await browser.goto(`${localhostBase(baseUrl)}/#/a/${encodeURIComponent(id)}`);
	const phone = await isPhone(browser);
	if (phone) {
		await screen.getByRole("button", { name: /^Git: / }).click();
		const sheet = screen.getByTestId("git-sheet");
		await sheet.getByRole("button", { name: /PR #1402/ }).click();
		await sheet.getByRole("button", { name: "Review" }).click();
	} else {
		await openHeaderDetails(browser);
		await browser
			.locator(".session-header")
			.getByRole("button", { name: /^PR #1402/ })
			.click();
		await screen
			.getByRole("dialog", { name: "Pull request" })
			.getByRole("button", { name: "Review" })
			.click();
	}
	const view = phone
		? browser.locator(".prv-phone")
		: screen.getByRole("main", { name: "Pull request review" });
	await expect(
		browser.locator(phone ? ".prv-phone .prv-title h2" : ".prv-title h2"),
	).toContainText("Fix the token refresh race");
	return { id, view, phone };
}

describe("PR review", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("summary, checks, files, comments, reply/resolve, and review submit", async ({
		browser,
		screen,
		request,
		app,
	}) => {
		const { id, view, phone } = await openReview(
			browser,
			screen,
			request,
			app.baseUrl,
		);
		if (!phone)
			expect(await browser.url()).toContain(`#/pr/${encodeURIComponent(id)}`);
		await expect(
			view.getByRole("region", { name: "Description" }),
		).toContainText("Two refreshes that start together raced");
		const tabs = view.getByRole("tablist", { name: "Review" });
		await expect(
			view.getByRole("progressbar", { name: "Files reviewed" }),
		).toHaveAttribute("value", "0");
		await browser
			.locator(".prv-stats")
			.getByRole("button", { name: /failing/ })
			.click();
		await expect(tabs.getByRole("tab", { name: /^Checks/ })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		await expect(browser.locator(".g-check")).toHaveCount(3);
		await tabs.getByRole("tab", { name: /^Files/ }).click();

		if (phone)
			await view
				.getByRole("button", { name: /refresh\.ts/ })
				.first()
				.click();
		else
			await expect(
				view.getByRole("list", { name: "Changed files" }).getByRole("listitem"),
			).toHaveCount(4);

		const fileScope = phone
			? browser.locator(".prv-phone-file")
			: view.getByRole("region", { name: "src/auth/refresh.ts" });
		const thread = fileScope
			.getByRole("region", { name: "Thread by reviewer" })
			.filter({ hasText: "Use the mutex here too." })
			.first();
		await expect(thread).toContainText("Use the mutex here too.");
		if (!phone)
			await browser
				.locator(".ds-diff-cell.add")
				.filter({ hasText: "method" })
				.first()
				.hover();
		await fileScope.getByRole("button", { name: "Comment on line 41" }).click();
		await fileScope
			.getByRole("textbox", { name: "New comment" })
			.fill("Keep the method on one line.");
		await fileScope.getByRole("button", { name: "Comment" }).click();
		await proveInSheet(screen);
		await expectToast(browser, "Comment added");
		if (!phone) {
			await thread.getByRole("button", { name: "Reply" }).click();
			await thread
				.getByRole("textbox", { name: "Reply" })
				.fill("Done: it runs under the lock now.");
			await thread.getByRole("button", { name: "Reply" }).click();
			await expectToast(browser, "Reply added");
		}
		await thread.getByRole("button", { name: "Resolve" }).click();
		await expectToast(browser, "Thread resolved");
		if (phone) {
			await browser.mouse.move(1, 600);
			await expect(browser.locator("[data-sonner-toast]")).toHaveCount(0, {
				timeout: 15_000,
			});
			await screen.getByRole("button", { name: "Back" }).last().click();
		}

		await (phone ? browser.locator(".prv-phone:not(.prv-phone-file)") : view)
			.getByRole("button", { name: "Submit review" })
			.click();
		const form = phone
			? screen.getByTestId("review-sheet")
			: screen.getByRole("dialog", { name: "Submit review" });
		await expect(form.getByRole("radio", { name: /Approve/ })).toBeDisabled();
		await form.getByLabel("Review summary").fill("Looks right to me.");
		await form.getByRole("button", { name: "Submit review" }).click();
		await expectToast(browser, "Review submitted");
		if (!phone) {
			await tabs.getByRole("tab", { name: /Summary/ }).click();
			await expect(view.getByRole("region", { name: "Reviews" })).toContainText(
				"Looks right to me.",
			);
		}
	});

	test("validation error, head-change draft, and reload progress", async ({
		browser,
		screen,
		request,
		app,
		errors,
	}) => {
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { ownPr: false },
			fail: {
				op: "comment",
				message: "Validation Failed: line must be part of the diff",
			},
		});
		const { view } = await openReview(browser, screen, request, app.baseUrl);
		await view.getByRole("tab", { name: /Files/ }).click();
		const refresh = view.getByRole("region", { name: "src/auth/refresh.ts" });
		const row = browser
			.locator(".ds-diff-cell.del")
			.filter({ hasText: "await fetch" })
			.first();
		await row.hover();
		await row.getByRole("button", { name: "Comment on old line 39" }).click();
		await refresh
			.getByRole("textbox", { name: "New comment" })
			.fill("Why move this?");
		await refresh.getByRole("button", { name: "Comment" }).click();
		await proveInSheet(screen);
		await expectToast(browser, "Couldn't add the comment");

		await refresh.getByRole("button", { name: "Mark reviewed" }).click();
		await browser.reload();
		await view.getByRole("tab", { name: /Files/ }).click();
		await expect(
			refresh.getByRole("button", { name: "Reviewed" }),
		).toHaveAttribute("aria-pressed", "true");
		await view.getByRole("button", { name: "Submit review" }).click();
		const form = screen.getByRole("dialog", { name: "Submit review" });
		await form.getByRole("radio", { name: /Request changes/ }).check();
		await form.getByLabel("Review summary").fill("Please keep the new test.");
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { head: "a".repeat(40) },
		});
		const submit = form.getByRole("button", { name: "Submit review" });
		await submit.click();
		await proveInSheet(screen);
		await expect(form.getByRole("alert")).toContainText(
			"The pull request changed",
		);
		await form.getByRole("button", { name: "Cancel" }).click();
		await view.getByRole("button", { name: "Submit review" }).click();
		await form
			.getByRole("button", { name: "Use draft on this revision" })
			.click();
		await submit.click();
		await expectToast(browser, "Changes requested");
		allow409(errors);
	});
});
