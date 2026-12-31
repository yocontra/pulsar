import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { launch } from "@e2e-dev/core";
import { surfaceOf, web } from "@e2e-dev/web/engine";
import {
	AUDIT_STATES,
	auditIds,
	openState,
	prepare,
} from "../e2e/audit-states.ts";
import {
	DESKTOP_VIEWPORT,
	IPHONE_13_MINI_UA,
	REAL_PHONE_VIEWPORT,
} from "../e2e/services.ts";
import { horizontalOverflow, type OverflowOffender } from "../e2e/ui-audit.ts";

// The UI audit capture: screenshots and a horizontal-overflow report of every
// route and state (web/e2e/audit-states.ts) in six variants under
// web/test-results/ui-audit-shots/<variant>/.
// Usage:
//   bun run shots:audit
//   bun web/scripts/ui-audit.ts --variant phone-large-text -g settings
const OUT =
	process.env.SHOTS_DIR ??
	new URL("../test-results/ui-audit-shots/", import.meta.url).pathname;

interface Variant {
	name: string;
	phone: boolean;
	width: number;
	height: number;
	colorScheme: "light" | "dark";
	rootPx: number;
	deviceScaleFactor: number;
	userAgent?: string;
}

const VARIANTS: Variant[] = [
	{
		name: "desktop-light",
		phone: false,
		...DESKTOP_VIEWPORT,
		colorScheme: "light",
		rootPx: 16,
		deviceScaleFactor: 1,
	},
	{
		name: "desktop-dark",
		phone: false,
		...DESKTOP_VIEWPORT,
		colorScheme: "dark",
		rootPx: 16,
		deviceScaleFactor: 1,
	},
	{
		name: "desktop-narrow",
		phone: false,
		width: 1100,
		height: 720,
		colorScheme: "light",
		rootPx: 16,
		deviceScaleFactor: 1,
	},
	{
		name: "phone-light",
		phone: true,
		...REAL_PHONE_VIEWPORT,
		colorScheme: "light",
		rootPx: 17,
		deviceScaleFactor: 3,
		userAgent: IPHONE_13_MINI_UA,
	},
	{
		name: "phone-dark",
		phone: true,
		...REAL_PHONE_VIEWPORT,
		colorScheme: "dark",
		rootPx: 17,
		deviceScaleFactor: 3,
		userAgent: IPHONE_13_MINI_UA,
	},
	{
		name: "phone-large-text",
		phone: true,
		...REAL_PHONE_VIEWPORT,
		colorScheme: "light",
		rootPx: 23,
		deviceScaleFactor: 3,
		userAgent: IPHONE_13_MINI_UA,
	},
];

interface StateReport {
	state: string;
	url: string;
	rootPx: number;
	actionError: string | null;
	errors: string[];
	overflow: OverflowOffender[];
}

function freePort(): Promise<number> {
	return new Promise((ok) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			s.close(() => ok(typeof a === "object" && a ? a.port : 0));
		});
	});
}

function arg(flag: string): string | undefined {
	const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
	if (eq) return eq.slice(flag.length + 1);
	const i = process.argv.indexOf(flag);
	return i > 0 ? process.argv[i + 1] : undefined;
}

const variantFilter = arg("--variant") ?? arg("--project");
const grepRaw = arg("-g") ?? arg("--grep");
const grep = grepRaw ? new RegExp(grepRaw) : null;

const selected = VARIANTS.filter(
	(v) => !variantFilter || v.name === variantFilter,
);
if (selected.length === 0) {
	console.error(`Unknown variant: ${variantFilter}`);
	process.exit(2);
}

const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(
	process.execPath,
	[resolve(import.meta.dirname, "../mock/server.ts")],
	{
		cwd: resolve(import.meta.dirname, "../.."),
		env: {
			...process.env,
			PULSAR_MOCK_PORT: String(port),
			PULSAR_MOCK_STEADY: "1",
			PULSAR_MOCK_STREAM: "0",
			PULSAR_MOCK_FEATURES: "hosted,usage,subagents,session-sharing",
		},
		stdio: "ignore",
	},
);

async function waitReady() {
	for (let i = 0; i < 400; i++) {
		try {
			const r = await fetch(`${baseUrl}/api/v1/hello`);
			if (r.ok) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("mock server did not start");
}

let failed = false;
const engine = web({ viewport: DESKTOP_VIEWPORT });
const host = await launch(engine, { app: { url: baseUrl } });
try {
	await waitReady();
	const ids = await auditIds(baseUrl);
	const session = await host.newSession();
	try {
		const pwBrowser = surfaceOf(engine)?.context().browser();
		if (!pwBrowser) throw new Error("could not access browser instance");
		for (const v of selected) {
			const dir = `${OUT.replace(/\/$/, "")}/${v.name}`;
			mkdirSync(`${dir}/data`, { recursive: true });
			const reports: StateReport[] = [];
			const states = AUDIT_STATES.filter(
				(s) =>
					(!s.only || s.only === (v.phone ? "phone" : "desktop")) &&
					(!grep || grep.test(s.name)),
			);
			const context = await pwBrowser.newContext({
				baseURL: baseUrl,
				viewport: { width: v.width, height: v.height },
				colorScheme: v.colorScheme,
				deviceScaleFactor: v.deviceScaleFactor,
				userAgent: v.userAgent,
				isMobile: v.phone,
				hasTouch: v.phone,
				serviceWorkers: "block",
			});
			try {
				for (const state of states) {
					const page = await context.newPage();
					try {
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
							Number.parseFloat(
								getComputedStyle(document.documentElement).fontSize,
							),
						);
						await page.screenshot({ path: `${dir}/${state.name}.png` });
						const report: StateReport = {
							state: state.name,
							url: page.url().replace(baseUrl, ""),
							rootPx,
							actionError,
							errors: [...new Set(errors)].slice(0, 8),
							overflow: await horizontalOverflow(page),
						};
						writeFileSync(
							`${dir}/data/${state.name}.json`,
							JSON.stringify(report, null, 1),
						);
						reports.push(report);
						if (rootPx !== v.rootPx) {
							console.error(
								`${v.name}/${state.name}: expected rootPx=${v.rootPx}, got ${rootPx}`,
							);
							failed = true;
						}
						console.log(`${v.name}/${state.name}`);
					} finally {
						await page.close();
					}
				}
			} finally {
				await context.close();
			}
			writeFileSync(`${dir}/report.json`, JSON.stringify(reports, null, 1));
		}
	} finally {
		await session.close();
	}
} finally {
	await host.close();
	server.kill("SIGTERM");
}

if (failed) process.exit(1);
