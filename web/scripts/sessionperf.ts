import { writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import {
	arg,
	DAEMON_PORT,
	failWithPerfDebug,
	groupBy,
	median,
	openPerfContext,
	PROXY_PORT,
	printWaterfall,
	startDaemon,
	startProxy,
	waitForSwActive,
} from "./perf-harness.ts";

const RTT = Number(arg("rtt", "150"));
const RUNS = Number(arg("runs", "3"));
const OUT = arg("out", "");
const LOG = arg("log", "");
const ONLY = arg("only", "");
const TLS = process.argv.includes("--tls");
const TLS_PORT = DAEMON_PORT + 2;
if (!LOG) throw new Error("--log <claude transcript.jsonl> is required");

const MARKS = `
(() => {
	performance.setResourceTimingBufferSize(5000);
	window.__marks = {};
	window.__t0 = 0;
	const vis = (sel) => {
		for (const el of document.querySelectorAll(sel)) {
			const r = el.getBoundingClientRect();
			if (r.width > 0 && r.height > 0) return true;
		}
		return false;
	};
	// A message with text (the loading skeleton's turns are empty).
	const text = (sel) => {
		for (const el of document.querySelectorAll(sel)) {
			const r = el.getBoundingClientRect();
			if (r.width > 0 && r.height > 0 && el.textContent.trim()) return true;
		}
		return false;
	};
	const check = () => {
		const m = window.__marks;
		const at = performance.now() - window.__t0;
		if (!m.first && text('.ds-turn--assistant, .ds-turn--user')) m.first = at;
		if (!m.header && vis('.session-header h1, .p-agent-header .p-nav-title')) m.header = at;
		if (!m.composer && vis('.composer-input')) m.composer = at;
	};
	new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
	const tick = () => { check(); requestAnimationFrame(tick); };
	requestAnimationFrame(tick);
})();
`;

type Marks = Record<string, number>;
interface Run {
	profile: string;
	visit: string;
	marks: Marks;
	requests: Array<{ name: string; start: number; end: number }>;
}

const ready = (page: Page) =>
	page.waitForFunction(
		() => {
			const m = (window as unknown as { __marks: Marks }).__marks;
			return m.first && m.header && m.composer;
		},
		undefined,
		{ timeout: 60_000 },
	);

async function collect(page: Page, since = 0) {
	await page.waitForTimeout(300);
	return page.evaluate((since) => {
		const marks = (window as unknown as { __marks: Marks }).__marks;
		const requests = (
			performance.getEntriesByType("resource") as PerformanceResourceTiming[]
		)
			.filter((e) => e.startTime >= since)
			.map((e) => ({
				name: new URL(e.name).pathname.slice(0, 80),
				start: Math.round(e.startTime - since),
				end: Math.round(e.responseEnd - since),
			}));
		return {
			marks: Object.fromEntries(
				Object.entries(marks).map(([k, v]) => [k, Math.round(v)]),
			),
			requests,
		};
	}, since);
}

async function measure(
	profile: "desktop" | "phone",
	id: string,
): Promise<Run[]> {
	const { browser, context } = await openPerfContext(profile, {
		baseURL: TLS
			? `https://localhost:${PROXY_PORT}`
			: `http://127.0.0.1:${PROXY_PORT}`,
		ignoreHTTPSErrors: TLS,
		marksScript: MARKS,
	});
	const out: Run[] = [];
	for (const visit of ["cold", "warm"]) {
		const page = await context.newPage();
		await page.goto(`/#/a/${encodeURIComponent(id)}`);
		await ready(page).catch((e) =>
			failWithPerfDebug(page, "session", profile, e),
		);
		out.push({ profile, visit: `link-${visit}`, ...(await collect(page)) });
		if (visit === "cold") await waitForSwActive(page);
		await page.close();
	}
	const page = await context.newPage();
	await page.goto("/");
	const row = page
		.locator("[data-agent], .d-card-row")
		.filter({ hasText: "bigchat" })
		.first();
	await row.waitFor({ timeout: 30_000 });
	await page.waitForTimeout(1500);
	const since = await page.evaluate(() => {
		const w = window as unknown as { __marks: Marks; __t0: number };
		w.__marks = {};
		w.__t0 = performance.now();
		return w.__t0;
	});
	await row.click();
	await ready(page);
	out.push({ profile, visit: "tap", ...(await collect(page, since)) });
	await browser.close();
	return out;
}

const daemon = await startDaemon({
	PULSAR_REAL_BIG_TRANSCRIPT: LOG,
	...(TLS && {
		PULSAR_REAL_TLS_PORT: String(TLS_PORT),
		PULSAR_REAL_TLS_HOSTS: `localhost:${PROXY_PORT}`,
		PULSAR_REAL_TLS_H1: "0",
	}),
});
const proxy = await startProxy(RTT / 2, TLS ? TLS_PORT : DAEMON_PORT);
const all: Run[] = [];
try {
	const ids = (await (
		await fetch(`http://127.0.0.1:${DAEMON_PORT + 1}/agents`)
	).json()) as { bigchat: string };
	for (const profile of ["desktop", "phone"] as const) {
		if (ONLY && profile !== ONLY) continue;
		for (let i = 0; i < RUNS; i++)
			all.push(...(await measure(profile, ids.bigchat)));
	}
} finally {
	proxy.close();
	daemon.kill("SIGTERM");
}
console.log(
	`RTT ${RTT} ms, ${RUNS} runs, medians (ms; link: from navigation, tap: from the tap)`,
);
console.log("profile  visit        first  header  composer");
const groups = groupBy(all, (r) => `${r.profile}|${r.visit}`);
for (const [k, rs] of groups) {
	const [p, v] = k.split("|");
	const m = (n: string) =>
		String(median(rs.map((r) => r.marks[n] ?? Number.NaN)));
	console.log(
		`${p!.padEnd(8)} ${v!.padEnd(11)} ${m("first").padStart(6)} ${m("header").padStart(7)} ${m("composer").padStart(9)}`,
	);
}
for (const [k, rs] of groups) {
	const r = rs[rs.length - 1]!;
	printWaterfall(
		`${k}  first=${r.marks.first}`,
		r.requests,
		(q) => q.start <= (r.marks.first ?? 0) + 50,
		45,
	);
}
if (OUT) writeFileSync(OUT, JSON.stringify({ rtt: RTT, runs: all }, null, 1));
process.exit(0);
