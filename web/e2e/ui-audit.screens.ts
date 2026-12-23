import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
	AUDIT_STATES,
	type AuditIds,
	auditIds,
	openState,
	prepare,
} from "./audit-states.ts";
import { horizontalOverflow, type OverflowOffender } from "./ui-audit.ts";

// The UI audit capture: every route and state (audit-states.ts) in the six
// variants of playwright.ui-audit.config.ts. For each state it writes
// <variant>/<state>.png and <variant>/data/<state>.json (URL, root font size,
// console errors, horizontal overflow), then <variant>/report.json with all of
// them. Not part of the e2e run:
//   bun run shots:audit            (builds first)
//   bun run shots:audit -- --project=phone-large-text -g settings
const OUT =
	process.env.SHOTS_DIR ??
	new URL("../test-results/ui-audit-shots/", import.meta.url).pathname;

interface StateReport {
	state: string;
	url: string;
	rootPx: number;
	actionError: string | null;
	errors: string[];
	overflow: OverflowOffender[];
}

const variant = () => {
	const name = test.info().project.name;
	const phone = name.startsWith("phone");
	return {
		name,
		phone,
		rootPx: !phone ? 16 : name === "phone-large-text" ? 23 : 17,
		dir: `${OUT.replace(/\/$/, "")}/${name}`,
	};
};

let ids: AuditIds | undefined;

test.describe("ui audit", () => {
	for (const state of AUDIT_STATES)
		test(state.name, async ({ page, request, baseURL }) => {
			const v = variant();
			test.skip(!!state.only && state.only !== (v.phone ? "phone" : "desktop"));
			ids ??= await auditIds(request);
			await prepare(page, v.phone ? v.rootPx : undefined);
			const errors: string[] = [];
			page.on("console", (m) => {
				if (m.type() === "error") errors.push(m.text().slice(0, 200));
			});
			page.on("pageerror", (err) =>
				errors.push(`pageerror: ${String(err).slice(0, 200)}`),
			);
			const actionError = await openState(page, state, ids, v.phone);
			const rootPx = await page.evaluate(() =>
				Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
			);
			mkdirSync(`${v.dir}/data`, { recursive: true });
			await page.screenshot({ path: `${v.dir}/${state.name}.png` });
			const report: StateReport = {
				state: state.name,
				url: page.url().replace(baseURL ?? "", ""),
				rootPx,
				actionError,
				errors: [...new Set(errors)].slice(0, 8),
				overflow: await horizontalOverflow(page),
			};
			writeFileSync(
				`${v.dir}/data/${state.name}.json`,
				JSON.stringify(report, null, 1),
			);
			// A phone at 13 px or a desktop at 13 px is not what people see.
			expect(rootPx, "root font size").toBe(v.rootPx);
		});

	test.afterAll(() => {
		const v = variant();
		let files: string[];
		try {
			files = readdirSync(`${v.dir}/data`).filter((f) => f.endsWith(".json"));
		} catch {
			return;
		}
		const known = new Set(AUDIT_STATES.map((s) => `${s.name}.json`));
		writeFileSync(
			`${v.dir}/report.json`,
			JSON.stringify(
				files
					.filter((f) => known.has(f))
					.sort()
					.map((f) => JSON.parse(readFileSync(`${v.dir}/data/${f}`, "utf8"))),
				null,
				1,
			),
		);
	});
});
