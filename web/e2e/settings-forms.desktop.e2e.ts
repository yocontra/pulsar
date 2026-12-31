import { expect, test } from "./fixtures.ts";
import { withMockSession } from "./helpers.ts";

test("a failed or unrelated save keeps what you typed in the settings forms", async ({
	page,
	request,
	errors,
}) => {
	await withMockSession(page, request);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	const sections = page.getByRole("navigation", { name: "Settings sections" });
	await sections.getByRole("button", { name: "Agent control" }).click();
	let fail = true;
	await page.route("**/settings/guardrails*", (r) =>
		fail && r.request().method() === "PUT"
			? r.fulfill({ status: 500, json: { error: { message: "no" } } })
			: r.fallback(),
	);
	const pattern = page.getByLabel("Guardrail pattern");
	const reason = page.getByLabel("Guardrail reason");
	await pattern.fill("rm -rf /");
	await reason.fill("Too risky");
	const add = page.getByRole("button", { name: "Add guardrail" });
	await add.click();
	await expect(page.getByText(/Couldn't save the guardrails/)).toBeVisible();
	await expect(pattern).toHaveValue("rm -rf /");
	await expect(reason).toHaveValue("Too risky");
	fail = false;
	await add.click();
	await expect(pattern).toHaveValue("");
	await expect(reason).toHaveValue("");

	await sections.getByRole("button", { name: "Integrations" }).click();
	await page.locator('button[data-provider="linear"]').click();
	await page.locator('button[data-provider="jira"]').click();
	await page.getByLabel("Jira API token").fill("jira-secret");
	await page.getByLabel("Linear API key").fill("lin_api_test");
	await page.getByRole("button", { name: "Save Linear" }).click();
	await expect(page.getByLabel("Linear API key")).toHaveValue("");
	await expect(page.getByLabel("Jira API token")).toHaveValue("jira-secret");
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 500/.test(e)),
	);
});
