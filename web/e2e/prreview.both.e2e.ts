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
	apiGet,
	expectToast,
	isPhone,
	mockPost,
	restoreMock,
	setupPasskey,
} from "./helpers.ts";
import { softAuthenticator } from "./soft-webauthn.ts";
import { contrastFailures } from "./ui-audit.ts";

/**
 * PR review (web/src/features/prreview): Summary / Files / Checks tabs,
 * line threads, line comments, replies, resolving, and review submission
 * (desktop dialog and phone sheets/pages).
 */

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
	await expect(sheet.getByRole("heading", { level: 2 })).toHaveText(
		"Pull request",
	);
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
			test.slow(
				browserName === "webkit",
				"WebKit runs the full passkey and review flow",
			);
			await openPhoneReview(page, request);
			const view = page.locator(".prv-phone");
			await expect(
				view.getByRole("region", { name: "Description" }),
			).toContainText("Two refreshes that start together raced");
			expect(await contrastFailures(page, ".prv-phone *")).toEqual([]);
			const tabs = view.getByRole("tablist", { name: "Review" });
			await tabs.getByRole("tab", { name: "Files" }).click();
			expect(await contrastFailures(page, ".prv-seg *")).toEqual([]);
			await tabs.getByRole("tab", { name: "Checks" }).click();
			await expect(view.locator(".g-check")).toHaveCount(3);
			await tabs.getByRole("tab", { name: "Files" }).click();
			await expect(view).toContainText("2 open threads");
			await view
				.getByRole("button", { name: /refresh\.ts/ })
				.first()
				.click();

			const file = page.locator(".prv-phone-file");
			await expect(file.locator(".prv-loose")).toContainText("Outdated");
			const open = file
				.locator(".prv-at-line")
				.getByRole("region", { name: "Thread by reviewer", exact: true });
			await expect(open).toContainText("Use the mutex here too.");
			expect(
				await contrastFailures(page, ".prv-thread *, .cv-section-head *"),
			).toEqual([]);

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
			await expect(
				page.locator(".prv-phone:not(.prv-phone-file) .prv-title"),
			).toBeVisible();
			await page
				.locator(".prv-phone:not(.prv-phone-file)")
				.getByRole("button", { name: "Submit review" })
				.click();
			const sheet = page.getByTestId("review-sheet");
			await expect(sheet.getByRole("heading", { level: 2 })).toHaveText(
				"Submit review",
			);
			await expect(
				sheet.getByRole("radio", { name: /Approve/ }),
			).toBeDisabled();
			expect(
				await contrastFailures(
					page,
					'[data-testid="review-sheet"] .p-sheet-frame *',
				),
			).toEqual([]);
			await sheet
				.getByLabel("Review summary")
				.fill("Good to go once CI passes.");
			await sheet.getByRole("button", { name: "Submit review" }).click();
			await expectToast(page, "Review submitted");
			await expect(
				page.getByRole("dialog", { name: "Submit review" }),
			).toHaveCount(0);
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
		await expect(tabs.getByRole("tab", { name: /Summary/ })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		await expect(
			main.getByRole("region", { name: "Description" }),
		).toContainText("Two refreshes that start together raced");
		await expect(main.getByRole("region", { name: "Reviews" })).toContainText(
			"The retry path still races",
		);
		await expect(main.locator(".prv-stats")).toContainText("2 open threads");
		expect(await contrastFailures(page, ".prv-page *")).toEqual([]);
		await tabs.getByRole("tab", { name: /Checks/ }).click();
		await expect(tabs.getByRole("tab", { name: /Checks/ })).toContainText(
			"1 failing",
		);
		await expect(main.locator(".g-check").first()).toHaveClass(/fail/);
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
		const old = refresh.locator(".prv-loose");
		await expect(old).toContainText("Outdated");
		await expect(old).toContainText("was line 30");
		await expect(
			old.getByRole("region", { name: "Thread by reviewer, resolved" }),
		).toContainText("Line 80");
		const tests = main.getByRole("region", { name: "test/refresh.test.ts" });
		const done = tests.getByRole("region", {
			name: "Thread by reviewer, resolved",
		});
		await expect(done).not.toContainText("Assert the token too.");
		await done.getByRole("button", { name: "Show 2 comments" }).click();
		await expect(done).toContainText("Done in the next commit.");
		await expect(
			main.getByRole("region", { name: "docs/flow.png" }),
		).toContainText("No line changes to show.");
		await expect(
			main.getByRole("region", { name: "src/auth/lock.ts" }),
		).toContainText("No line changes to show.");
		expect(
			await contrastFailures(
				page,
				".prv-files-nav *, .prv-file-head *, .prv-thread *, .ds-diff-ln",
			),
		).toEqual([]);

		const row = refresh
			.locator(".ds-diff-cell.add", { hasText: "method" })
			.first();
		await row.hover();
		await row.getByRole("button", { name: "Comment on line 41" }).click();
		const box = refresh.getByRole("textbox", { name: "New comment" });
		await box.fill("Keep the method on one line.");
		await refresh.getByRole("button", { name: "Comment", exact: true }).click();
		await proveInSheet(page);
		await expectToast(page, "Comment added");
		await expect(
			refresh.getByRole("region", { name: "Thread by operator" }),
		).toContainText("Keep the method on one line.");

		await open.getByRole("button", { name: "Reply" }).click();
		await open
			.getByRole("textbox", { name: "Reply" })
			.fill("Done: it runs under the lock now.");
		await open.getByRole("button", { name: "Reply", exact: true }).click();
		await expectToast(page, "Reply added");
		await expect(open).toContainText("Done: it runs under the lock now.");
		await open.getByRole("button", { name: "Resolve" }).click();
		await expectToast(page, "Thread resolved");
		await expect(
			refresh
				.locator(".prv-at-line")
				.getByRole("region", { name: "Thread by reviewer, resolved" }),
		).toHaveCount(1);
		await expect(main.getByRole("tab", { name: /Files/ })).toContainText(
			"2 open",
		);

		await main.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		await expect(form.getByRole("radio", { name: /Approve/ })).toBeDisabled();
		await expect(form.locator(".prv-event.off").first()).toHaveAttribute(
			"title",
			"You can't approve or request changes on your own PR.",
		);
		const submit = form.getByRole("button", { name: "Submit review" });
		await expect(submit).toBeDisabled();
		await expect(submit).toHaveAttribute("title", "Write a summary first.");
		await form.getByLabel("Review summary").fill("Looks right to me.");
		expect(await contrastFailures(page, ".prv-pop *")).toEqual([]);
		await submit.click();
		await expectToast(page, "Review submitted");
		await expect(form).toHaveCount(0);
		await tabs.getByRole("tab", { name: /Summary/ }).click();
		await expect(main.getByRole("region", { name: "Reviews" })).toContainText(
			"Looks right to me.",
		);
	});

	test("no PR: the page says so", async ({ page, request }) => {
		test.skip(!isPhone(), "phone only");
		const id = await agentId(request, "name=apparish-auth");
		await mockPost(request, "git", {
			agent: "apparish-auth",
			set: { pr: null },
		});
		await page.goto(`${localhostBase()}/#/pr/${encodeURIComponent(id)}`);
		await expect(page.getByText("No PR for this branch.")).toBeVisible();
	});

	test("someone else's PR: request changes; a refused write toasts GitHub's words", async ({
		page,
		request,
		context,
		errors,
	}) => {
		test.skip(isPhone(), "desktop only");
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
		await expectToast(page, "Action failed");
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

	test("a verdict stays on the original commit and preserves its draft after changes", async ({
		page,
		request,
		context,
		errors,
	}) => {
		test.skip(isPhone(), "desktop only");
		const { main } = await openDesktopReview(page, request, context);
		await main.getByRole("button", { name: "Submit review" }).click();
		const form = page.getByRole("dialog", { name: "Submit review" });
		const summary = form.getByLabel("Review summary");
		const submit = form.getByRole("button", { name: "Submit review" });
		await summary.fill("Please keep the new test.");
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { head: "a".repeat(40) },
		});
		await submit.click();
		await proveInSheet(page);
		await expect(form.getByRole("alert")).toContainText(
			"The pull request changed",
		);
		await expect(submit).toBeDisabled();
		await expect(summary).toHaveValue("Please keep the new test.");
		await form.getByRole("button", { name: "Cancel" }).click();
		await main.getByRole("tab", { name: /Files/ }).click();
		await main.getByRole("button", { name: "Submit review" }).click();
		await expect(summary).toHaveValue("Please keep the new test.");
		await expect(submit).toBeDisabled();
		await form
			.getByRole("button", { name: "Use draft on this revision" })
			.click();
		await expect(submit).toBeEnabled();
		await submit.click();
		await expectToast(page, "Review submitted");
		allow409(errors);
	});

	test("feedback never hides: threads not all read, and a diff that fails to load", async ({
		page,
		request,
		context,
		errors,
	}) => {
		test.skip(isPhone(), "desktop only");
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { threadsTruncated: true, failFile: "src/auth/refresh.ts" },
		});
		const { main } = await openDesktopReview(page, request, context);
		await expect(main.locator(".prv-stats")).toContainText("2+ open threads");
		const note = main.getByRole("note");
		await expect(note).toContainText(
			"Not every review thread or comment is shown here.",
		);
		await expect(
			note.getByRole("link", { name: "See them all on GitHub" }),
		).toHaveAttribute("href", /\/pull\/1402$/);
		await main.getByRole("tab", { name: /Files/ }).click();
		await expect(main.getByRole("tab", { name: /Files/ })).toContainText(
			"2+ open",
		);
		const refresh = main.getByRole("region", { name: "src/auth/refresh.ts" });
		await expect(refresh).toContainText("Couldn't load this diff.");
		const open = refresh
			.locator(".prv-loose")
			.getByRole("region", { name: "Thread by reviewer", exact: true })
			.filter({ hasText: "Use the mutex here too." });
		await expect(open).toContainText("Line 39");
		errors.splice(
			0,
			errors.length,
			...errors.filter((e) => !/status of 503/.test(e)),
		);
	});

	test("on another machine each write is one passkey check for exactly its params", async ({
		page,
		request,
		context,
	}) => {
		test.skip(isPhone(), "desktop only");
		const id = await agentId(request, "name=apparish-auth");
		const hello = await apiGet<{ machineId: string }>(request, "/api/v1/hello");
		await page.addInitScript(() => {
			(window as { __pulsarE2E?: object }).__pulsarE2E = {};
		});
		await setupPasskey(page, request, context);
		const address = `${hello.machineId}/${id}`;
		const act = (what: string, params: object) =>
			page.evaluate(
				async ({ address, what, params }) => {
					const h = (
						window as unknown as {
							__pulsarE2E: {
								api: {
									gitAct: (a: string, w: string, p: object) => Promise<unknown>;
								};
							};
						}
					).__pulsarE2E;
					try {
						return await h.api.gitAct(address, what, params);
					} catch (e) {
						return { code: (e as { code?: string }).code ?? "error" };
					}
				},
				{ address, what, params },
			);
		expect(
			await act("resolve", {
				number: 1402,
				thread: "PRRT_mock_open",
				resolved: true,
			}),
		).toEqual({ ok: true, resolved: true });
		expect(
			await act("reply", {
				number: 1402,
				thread: "PRRT_mock_open",
				body: "On it.",
			}),
		).toEqual({ ok: true });
		const review = await apiGet<{
			threads: {
				id: string;
				resolved: boolean;
				comments: { body: string }[];
			}[];
		}>(request, `/api/v1/agents/${encodeURIComponent(address)}/git/review`);
		const t = review.threads.find((x) => x.id === "PRRT_mock_open")!;
		expect(t.resolved).toBe(true);
		expect(t.comments.at(-1)?.body).toBe("On it.");
	});
});

test("PR review progress and drafts survive switching files or reload", async ({
	page,
	request,
}) => {
	const phone = isPhone();
	const id = await agentId(request, "name=apparish-auth");
	await page.goto(`/#/pr/${encodeURIComponent(id)}?t=files`);
	if (phone) {
		await page.getByRole("button", { name: "Next unresolved thread" }).click();
		const file = page.locator(".prv-phone-file:visible").last();
		await expect(
			file
				.getByRole("region", { name: "Thread by reviewer", exact: true })
				.filter({ hasText: "Use the mutex here too." }),
		).toBeFocused();
		await file.getByRole("button", { name: "Mark reviewed" }).click();
		await file
			.getByRole("button", { name: "Comment on line 41", exact: true })
			.click();
		await file
			.getByRole("textbox", { name: "New comment" })
			.fill("Keep this for later");
		await file.getByRole("button", { name: "Next unreviewed file" }).click();
		await expect(page).toHaveURL(/refresh\.test\.ts/);
		await page.goBack();
		const overview = page
			.locator(".prv-phone:not(.prv-phone-file):visible")
			.last();
		await overview
			.getByRole("button", { name: /refresh\.ts/ })
			.first()
			.click();
		await expect(
			file.getByRole("button", { name: "Reviewed", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await expect(
			file.getByRole("textbox", { name: "New comment" }),
		).toHaveValue("Keep this for later");
		return;
	}

	const main = page.getByRole("main", { name: "Pull request review" });
	await main.getByRole("button", { name: "Next unresolved thread" }).click();
	const refresh = main.getByRole("region", { name: "src/auth/refresh.ts" });
	const open = refresh
		.getByRole("region", { name: "Thread by reviewer", exact: true })
		.filter({ hasText: "Use the mutex here too." });
	await expect(open).toBeFocused();
	await refresh.getByRole("button", { name: "Mark reviewed" }).click();
	await main.getByRole("button", { name: "Next unreviewed file" }).click();
	await expect(
		main
			.getByRole("list", { name: "Changed files" })
			.getByRole("button", { name: /refresh.test.ts/ }),
	).toHaveAttribute("aria-current", "true");
	await open.getByRole("button", { name: "Reply", exact: true }).click();
	await open.getByRole("textbox", { name: "Reply" }).fill("Saved thread reply");
	await open.getByRole("button", { name: "Cancel" }).click();
	const add = refresh.getByRole("button", {
		name: "Comment on line 41",
		exact: true,
	});
	await add.hover();
	await add.click();
	await refresh
		.getByRole("textbox", { name: "New comment" })
		.fill("Saved inline text");
	const review = main.getByRole("button", { name: "Submit review" });
	const summary = page.getByRole("dialog", { name: "Submit review" });
	await review.click();
	await summary
		.getByRole("textbox", { name: "Review summary" })
		.fill("Saved verdict summary");
	await page.reload();
	await review.click();
	await expect(
		summary.getByRole("textbox", { name: "Review summary" }),
	).toHaveValue("Saved verdict summary");
	await summary.getByRole("button", { name: "Cancel" }).click();
	await expect(
		refresh.getByRole("button", { name: "Reviewed", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
	await expect(
		refresh.getByRole("textbox", { name: "New comment" }),
	).toHaveValue("Saved inline text");
	await open.getByRole("button", { name: "Resume reply" }).click();
	await expect(open.getByRole("textbox", { name: "Reply" })).toHaveValue(
		"Saved thread reply",
	);
	try {
		await mockPost(request, "prreview", {
			agent: "apparish-auth",
			set: { head: "d".repeat(40) },
		});
		await page.reload();
		await expect(
			refresh.getByRole("button", { name: "Mark reviewed" }),
		).toHaveAttribute("aria-pressed", "false");
		await expect(
			refresh.getByText("Saved inline text", { exact: true }),
		).toBeVisible();
		await expect(
			refresh.getByRole("textbox", { name: "New comment" }),
		).toHaveCount(0);
		await open.getByRole("button", { name: "Resume reply" }).click();
		await expect(
			open.getByRole("button", { name: "Reply", exact: true }),
		).toBeDisabled();
		await open
			.getByRole("button", { name: "Use reply on this revision" })
			.click();
		await expect(
			open.getByRole("button", { name: "Reply", exact: true }),
		).toBeEnabled();
		await add.hover();
		await add.click();
		await expect(
			refresh.getByRole("textbox", { name: "New comment" }),
		).toHaveValue("Saved inline text");
		await page.route("**/git/review", async (route) => {
			const response = await route.fetch();
			const review = await response.json();
			return route.fulfill({
				response,
				json: {
					...review,
					files: review.files.filter(
						(f: { path: string }) => f.path !== "src/auth/refresh.ts",
					),
					threads: review.threads.filter(
						(t: { path: string }) => t.path !== "src/auth/refresh.ts",
					),
				},
			});
		});
		await page.reload();
		await page
			.getByText("Saved drafts without an anchor (2)", { exact: true })
			.click();
		await expect(
			page.getByText("Saved inline text", { exact: true }),
		).toBeVisible();
		await expect(
			page.getByText("Saved thread reply", { exact: true }),
		).toBeVisible();
	} finally {
		await restoreMock(request);
	}
});
