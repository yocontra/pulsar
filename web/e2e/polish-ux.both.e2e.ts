import { agentId, expect, localhostBase, test } from "./fixtures.ts";
import {
	activeRoot,
	expectNoHorizontalOverflow,
	isPhone,
	MOD,
	restoreMock,
	VIEWPORTS,
} from "./helpers.ts";
import { contrastFailures } from "./ui-audit.ts";

test.describe("Polish, shortcuts, deep links & voice", () => {
	test.afterEach(({ request }) => restoreMock(request));

	test("Welcome card, remappable shortcuts, F6 & Cmd+2 split focus", async ({
		page,
		request,
	}) => {
		test.skip(isPhone(), "desktop only");
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		await page.setViewportSize(VIEWPORTS.desktop);
		await page.goto(`${localhostBase()}/`);
		const welcome = page.locator("[data-welcome-card]");
		await expect(welcome).toContainText("npx pulsar setup");
		expect(await contrastFailures(page, "[data-welcome-card] *")).toEqual([]);
		await welcome.getByRole("button", { name: "Keyboard shortcuts" }).click();
		const help = page.locator(".d-help");
		await help.getByRole("button", { name: "Remap Broadcast" }).click();
		await page.keyboard.press("Alt+Shift+KeyM");
		await help.getByRole("button", { name: "Close" }).click();
		await page.reload();
		await expect(welcome).toBeVisible();
		await page.keyboard.press("Alt+Shift+KeyM");
		await expect(page.locator("#bc-body")).toBeVisible();
		await page.keyboard.press("Escape");

		await page.setViewportSize(VIEWPORTS.laptop);
		await page.goto(`${localhostBase()}/#/a/${encodeURIComponent(authId)}`);
		await page
			.locator(".session-header")
			.getByRole("button", { name: "Split" })
			.click();
		await page.keyboard.press(`${MOD}+2`);
		await expect(page.locator(".d-split-pane").nth(1)).toHaveAttribute(
			"aria-current",
			"true",
		);
		await page.keyboard.press("F6");
		expect(
			await page.evaluate(() =>
				Boolean(document.activeElement?.closest(".d-side")),
			),
		).toBe(true);
	});

	test("Safe prompt deep link prefills without auto-sending and Two-Way Voice speaks", async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		const authId = await agentId(request, "name=apparish-auth machine=studio");
		const vp = phone ? VIEWPORTS.mini : VIEWPORTS.desktop;
		await page.setViewportSize(vp);
		await page.addInitScript(() => {
			const calls: Array<{ text: string; rate: number }> = [];
			(window as unknown as Record<string, unknown>).__spokenCalls = calls;
			(window as unknown as Record<string, unknown>).SpeechSynthesisUtterance =
				class {
					constructor(public text: string) {}
					rate = 1;
					voice = null;
					onstart = null;
					onend = null;
					onerror = null;
				};
			Object.defineProperty(window, "speechSynthesis", {
				configurable: true,
				value: {
					speak: (u: { text: string; rate: number }) =>
						calls.push({ text: u.text, rate: u.rate }),
					cancel() {},
					getVoices: () => [
						{ voiceURI: "mock-en", name: "Mock English", lang: "en-US" },
					],
					addEventListener() {},
					removeEventListener() {},
				},
			});
		});
		let autoSend = 0;
		page.on("request", (r) => {
			if (r.method() === "POST" && r.url().includes("/api/v1/send")) autoSend++;
		});
		const promptText = "Check staged changes on auth";
		await page.goto(
			`${localhostBase()}/?prompt=${encodeURIComponent(promptText)}&agent=${encodeURIComponent(authId)}`,
		);
		const cur = activeRoot(page);
		await expect(cur.locator(".composer-input")).toHaveValue(promptText);
		expect(autoSend).toBe(0);
		if (phone) await expectNoHorizontalOverflow(page, vp.width, 1);
		else
			expect(await contrastFailures(page, "[data-deeplink-banner] *")).toEqual(
				[],
			);
		await cur.getByRole("button", { name: "Read last reply" }).click();
		expect(
			await page.evaluate(
				() =>
					(window as unknown as { __spokenCalls: unknown[] }).__spokenCalls
						.length,
			),
		).toBeGreaterThan(0);
		await cur
			.locator("[data-deeplink-banner]")
			.getByRole("button", { name: "Clear" })
			.click();
	});
});
