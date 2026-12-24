import { expect, proveInSheet, test } from "../fixtures.ts";
import { allow409, apiGet } from "../helpers.ts";
import { REAL_LOCAL, realPasskey } from "./helpers.ts";

test.describe("terminal on a real daemon @real", () => {
	for (const phone of [false, true])
		test(`a shell runs a command and shows its output on ${phone ? "the phone" : "desktop"} @real`, async ({
			page,
			request,
			context,
			errors,
		}) => {
			test.setTimeout(60_000);
			if (phone) await page.setViewportSize({ width: 390, height: 844 });
			const { items } = await apiGet<{
				items: { id: string; name: string }[];
			}>(request, `${REAL_LOCAL}/api/v1/agents`);
			// "differ" works in a folder that exists.
			const id = items.find((a) => a.name === "differ")!.id;
			await realPasskey(page, request, context);
			await page.goto(`${REAL_LOCAL}/#/a/${encodeURIComponent(id)}`);
			if (phone) {
				await page
					.getByRole("button", { name: /^More/i })
					.filter({ visible: true })
					.first()
					.click();
				await page
					.getByText(/^Project/)
					.last()
					.click();
				await page.getByText("Terminal", { exact: true }).last().click();
			} else
				await page
					.getByRole("button", { name: "Terminal", exact: true })
					.first()
					.click();
			const term = page.getByRole("region", { name: "Integrated terminal" });
			// The open sheet hides the page from roles, so find the text by class.
			await expect(page.locator(".d-term-screen")).toContainText(
				"Confirm it's you to open the terminal.",
			);
			await proveInSheet(page);
			await term.getByRole("button", { name: "Open a new shell" }).click();
			await expect(term.getByText("Connected", { exact: true })).toBeVisible({
				timeout: 30_000,
			});
			await term.locator(".d-term-screen").click();
			await page.keyboard.type("echo OUT_$((40+2))");
			await page.keyboard.press("Enter");
			await expect(term.getByRole("log")).toContainText("OUT_42", {
				timeout: 20_000,
			});
			allow409(errors);
		});
});
