import type { AgentsPage } from "../src/api/types.ts";
import { expect, test } from "./fixtures.ts";
import { apiGet, withMockSession } from "./helpers.ts";

test("Retry of a failed message goes away while the next message is checked", async ({
	page,
	request,
	errors,
}) => {
	await withMockSession(page, request);
	const { items } = await apiGet<AgentsPage>(
		request,
		"/api/v1/agents?selector=project%3Dapparish&limit=3",
	);
	const ids = items.map((a) => encodeURIComponent(a.id)).join(",");
	const sent: string[] = [];
	let checks = 0;
	let release = () => {};
	const held = new Promise<void>((r) => {
		release = r;
	});
	await page.route("**/api/v1/send", async (r) => {
		const body = r.request().postDataJSON();
		if (body.dryRun) {
			if (++checks > 1) await held;
			return r.fallback();
		}
		sent.push(body.body);
		if (sent.length > 1) return r.fallback();
		await r.fulfill({ status: 500, json: { error: { message: "no" } } });
	});
	await page.goto(`/#/ids?ids=${ids}`);
	const field = page.locator(".composer-input");
	const composer = page.locator(".composer");
	const retry = composer.getByRole("button", { name: "Retry", exact: true });
	const confirm = page
		.getByRole("alertdialog")
		.getByRole("button", { name: /send to \d/i });
	const submit = async (text: string) => {
		await field.fill(text);
		await field.press("ControlOrMeta+Enter");
	};

	await submit("first");
	await confirm.click();
	await expect(retry).toBeVisible();
	expect(sent).toEqual(["first"]);

	await submit("second");
	await expect(composer.getByText("Checking recipients…")).toBeVisible();
	await expect(retry).toHaveCount(0);
	release();
	await confirm.click();
	await expect.poll(() => sent).toEqual(["first", "second"]);
	await expect(field).toHaveValue("");
	errors.splice(
		0,
		errors.length,
		...errors.filter((e) => !/status of 500/.test(e)),
	);
});
