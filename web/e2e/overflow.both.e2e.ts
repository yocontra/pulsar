import { hostedReport } from "../mock/hosted-data.ts";
import {
	AUDIT_STATES,
	type AuditIds,
	type AuditState,
	auditIds,
	openState,
} from "./audit-states.ts";
import { expect, test } from "./fixtures.ts";
import { isPhone } from "./helpers.ts";
import { expectNoSidewaysOverflow, setInsets } from "./ui-audit.ts";

// Nothing scrolls sideways that should not: the page, an Ionic page, a sheet,
// a dialog or a menu, and no control is cut off or pushed past the right
// edge. Code, diffs, terminals and Markdown tables may scroll inside their
// own box (HSCROLL_ALLOW in ui-audit.ts). The routes are the `main` states of
// the UI audit (audit-states.ts); the phone is 390 pt wide with a 17 px root,
// and the iPhone also runs at Larger Text (23 px).
let ids: AuditIds | undefined;

async function hosted(page: import("@playwright/test").Page) {
	await page.route("**/api/v1/hello", async (route) => {
		const res = await route.fetch();
		const hello = await res.json();
		await route.fulfill({
			response: res,
			json: { ...hello, features: [...hello.features, "hosted"] },
		});
	});
	await page.route(
		(u) => u.pathname === "/api/v1/hosted",
		(r) => r.fulfill({ json: hostedReport() }),
	);
}

function check(state: AuditState, rootPx: 17 | 23) {
	const large = rootPx === 23;
	test(`${state.name}${large ? " at Larger Text" : ""}`, async ({
		page,
		request,
	}) => {
		const phone = isPhone();
		test.skip(
			(!!state.only && state.only !== (phone ? "phone" : "desktop")) ||
				(large && test.info().project.name !== "ios"),
		);
		if (phone) {
			await page.setViewportSize({ width: 390, height: 844 });
			// Playwright's WebKit is desktop Safari: its `-apple-system-body` is
			// 13 px, so the test sets the iPhone's root size.
			await setInsets(page, { fontSize: rootPx });
		}
		if (state.name === "hosted") await hosted(page);
		ids ??= await auditIds(request);
		expect(await openState(page, state, ids, phone), "state opens").toBeNull();
		await expectNoSidewaysOverflow(page, state.name);
	});
}

const MAIN = AUDIT_STATES.filter((s) => s.main);

test.describe("no horizontal overflow", () => {
	for (const state of MAIN) check(state, 17);
	for (const state of MAIN.filter((s) => s.only !== "desktop"))
		check(state, 23);
});
