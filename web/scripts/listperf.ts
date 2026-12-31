import {
	failWithPerfDebug,
	groupBy,
	medianMark,
	ONLY,
	openPerfContext,
	printWaterfall,
	RTT,
	RUNS,
	waitForSwActive,
	withDaemon,
	writeRuns,
} from "./perf-harness.ts";

const H1 = process.argv.includes("--h1");
const MARKS = `
(() => {
	performance.setResourceTimingBufferSize(5000);
	const marks = {};
	const check = () => {
		const at = performance.now();
		const vis = (sel) => {
			for (const el of document.querySelectorAll(sel)) {
				const r = el.getBoundingClientRect();
				if (r.width > 0 && r.height > 0) return true;
			}
			return false;
		};
		if (!marks.tree && vis('[data-node^="m:"]')) marks.tree = at;
		if (!marks.children && vis('[data-node*="/p:"]')) marks.children = at;
		if (!marks.agent && vis('[data-agent], .d-card-row')) marks.agent = at;
		if (!marks.shell && vis('.boot-shell, .shell-skeleton, ion-app')) marks.shell = at;
	};
	new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true });
	const tick = () => { check(); if (!(marks.tree && marks.agent && marks.children)) requestAnimationFrame(tick); };
	requestAnimationFrame(tick);
	window.__marks = marks;
})();
`;

interface Run {
	profile: string;
	visit: "cold" | "warm";
	cpu: number;
	marks: Record<string, number>;
	requests: Array<{
		name: string;
		start: number;
		ttfb: number;
		end: number;
	}>;
}

async function measure(
	profile: "desktop" | "phone",
	cpu: number,
): Promise<Run[]> {
	const { context, close } = await openPerfContext(profile, MARKS);
	try {
		// Home on the phone is the agent wall: it has no machine rows, so no `tree`
		// and `children` marks.
		const hasTree = profile === "desktop";
		const out: Run[] = [];
		for (const visit of ["cold", "warm"] as const) {
			const page = await context.newPage();
			if (cpu > 1 && profile === "desktop") {
				const cdp = await context.newCDPSession(page);
				await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
			}
			await page.goto("/");
			await page
				.waitForFunction(
					(tree) => {
						const m = (window as unknown as { __marks: Record<string, number> })
							.__marks;
						return m?.agent && (m.tree || !tree);
					},
					hasTree,
					{ timeout: 60_000 },
				)
				.catch((e) => failWithPerfDebug(page, "listperf", profile, e));
			if (hasTree)
				await page
					.waitForFunction(
						() =>
							(window as unknown as { __marks: Record<string, number> }).__marks
								.children,
						undefined,
						{ timeout: 5000 },
					)
					.catch(() => {});
			await page.waitForTimeout(300);
			if (visit === "cold") {
				await page
					.waitForFunction(
						() => localStorage.getItem("pulsar.snapshot"),
						undefined,
						{ timeout: 5000 },
					)
					.catch(() => {});
				await waitForSwActive(page);
			}
			const r = await page.evaluate(() => {
				const marks = (window as unknown as { __marks: Record<string, number> })
					.__marks;
				const requests = (
					performance.getEntriesByType(
						"resource",
					) as PerformanceResourceTiming[]
				).map((e) => ({
					name: new URL(e.name).pathname + new URL(e.name).search,
					start: Math.round(e.startTime),
					ttfb: Math.round(e.responseStart || e.startTime),
					end: Math.round(e.responseEnd),
				}));
				const nav = performance.getEntriesByType(
					"navigation",
				)[0] as PerformanceNavigationTiming;
				requests.unshift({
					name: "(document)",
					start: 0,
					ttfb: Math.round(nav.responseStart),
					end: Math.round(nav.responseEnd),
				});
				return { marks: { ...marks }, requests };
			});
			out.push({
				profile,
				visit,
				cpu,
				marks: Object.fromEntries(
					Object.entries(r.marks).map(([k, v]) => [k, Math.round(v as number)]),
				),
				requests: r.requests,
			});
			await page.close();
		}
		return out;
	} finally {
		await close();
	}
}

const all: Run[] = [];
await withDaemon(
	async () => {
		const configs: Array<["desktop" | "phone", number]> = [
			["desktop", 1],
			["desktop", 4],
			["phone", 1],
		];
		for (const [profile, cpu] of configs) {
			if (ONLY && !`${profile}x${cpu}`.includes(ONLY)) continue;
			for (let i = 0; i < RUNS; i++) all.push(...(await measure(profile, cpu)));
		}
	},
	{ h1: H1 },
);

console.log(`RTT ${RTT} ms, ${RUNS} runs each, medians (ms from navigation):`);
console.log("profile          visit  shell   tree  children  agent");
const groups = groupBy(all, (r) => `${r.profile} cpu${r.cpu}x|${r.visit}`);
for (const [k, rs] of groups) {
	const [p, v] = k.split("|");
	const m = (n: string) => medianMark(rs, n);
	console.log(
		`${p!.padEnd(16)} ${v!.padEnd(5)} ${m("shell").padStart(6)} ${m("tree").padStart(6)} ${m("children").padStart(9)} ${m("agent").padStart(6)}`,
	);
}
for (const [k, rs] of groups) {
	const r = rs[rs.length - 1]!;
	printWaterfall(
		`${k}  tree=${r.marks.tree} children=${r.marks.children} agent=${r.marks.agent}`,
		r.requests,
		(q) => q.start <= (r.marks.agent ?? 0) + 50 || /api/.test(q.name),
		40,
	);
}
writeRuns(all);
process.exit(0);
