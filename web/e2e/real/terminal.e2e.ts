import { proveInSheet } from "../fixtures.ts";
import { allow409, apiGet } from "../helpers.ts";
import { describe, expect, test } from "./fixtures.ts";
import { realPasskey } from "./helpers.ts";

describe("terminal on a real daemon @real", { tags: ["phone"] }, () => {
	for (const phone of [false, true])
		test(`a shell runs a command and shows its output on ${phone ? "the phone" : "desktop"} @real`, async ({
			browser,
			screen,
			request,
			services,
			errors,
		}) => {
			test.setTimeout(60_000);
			const { url } = services.real;
			const local = url.replace("127.0.0.1", "localhost");
			if (phone) await browser.setViewport({ width: 390, height: 844 });
			const { items } = await apiGet<{
				items: { id: string; name: string }[];
			}>(request, `${local}/api/v1/agents`);
			const id = items.find((a) => a.name === "differ")!.id;
			await realPasskey(browser, request, url);
			await browser.goto(`${local}/#/a/${encodeURIComponent(id)}`);
			if (phone) {
				await screen
					.getByRole("button", { name: /^More/i, visible: true })
					.first()
					.click();
				await screen
					.getByText(/^Project/)
					.last()
					.click();
				await screen.getByText("Terminal").last().click();
			} else {
				await screen.getByRole("button", { name: "Terminal" }).first().click();
			}
			const term = screen.getByRole("region", { name: "Integrated terminal" });
			await expect(browser.locator(".d-term-screen")).toContainText(
				"Confirm it's you to open the terminal.",
			);
			await proveInSheet(screen);
			await term.getByRole("button", { name: "Open a new shell" }).click();
			await expect(term.getByText("Connected")).toBeVisible({
				timeout: 30_000,
			});
			await browser.locator(".d-term-screen").click();
			await browser.keyboard.type("echo OUT_$((40+2))");
			await browser.keyboard.press("Enter");
			await expect(browser.locator('[role="log"]').last()).toContainText(
				"OUT_42",
				{
					timeout: 20_000,
				},
			);
			allow409(errors);
		});
});
