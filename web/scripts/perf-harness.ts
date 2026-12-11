/**
 * Shared by the load benchmarks (listperf.ts, sessionperf.ts): a real
 * throwaway daemon (web/e2e/real/daemon.ts: temp HOME and PULSAR_HOME,
 * scanners off, fake agents) behind a TCP latency proxy.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { connect, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { chromium, devices, type Page, webkit } from "@playwright/test";

export const arg = (name: string, fallback: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1]! : fallback;
};

export const DAEMON_PORT = 47000 + Math.floor(Math.random() * 900);
export const PROXY_PORT = DAEMON_PORT + 950;

export function startDaemon(
	extra: Record<string, string> = {},
): Promise<ChildProcess> {
	const child = spawn(
		process.execPath,
		[resolve(import.meta.dir, "../e2e/real/daemon.ts")],
		{
			env: {
				...process.env,
				PULSAR_REAL_PORT: String(DAEMON_PORT),
				PULSAR_REAL_CONTROL_PORT: String(DAEMON_PORT + 1),
				PULSAR_NATIVE_PRESENCE: "off",
				PULSAR_NO_SCAN: "1",
				...extra,
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	return new Promise((ok, fail) => {
		child.stdout!.on("data", (d: Buffer) => {
			if (String(d).includes("real daemon:")) ok(child);
		});
		child.on("exit", (c) => fail(new Error(`daemon exited ${c}`)));
	});
}

/** A TCP proxy adding `oneWay` ms to every chunk, in order, both ways. */
export function startProxy(oneWay: number, target = DAEMON_PORT) {
	// The daemon checks Host and Origin: rewrite the proxy's port (same
	// length) to the daemon's on the way up.
	const fromPort = Buffer.from(`127.0.0.1:${PROXY_PORT}`);
	const toPort = Buffer.from(`127.0.0.1:${DAEMON_PORT}`);
	const rewrite = (d: Buffer) => {
		let i = d.indexOf(fromPort);
		while (i !== -1) {
			toPort.copy(d, i);
			i = d.indexOf(fromPort, i + 1);
		}
		return d;
	};
	const pipe = (from: Socket, to: Socket, up: boolean) => {
		let last = 0;
		from.on("data", (raw: Buffer) => {
			const d = up ? rewrite(raw) : raw;
			const at = Math.max(Date.now() + oneWay, last);
			last = at;
			setTimeout(() => to.write(d), at - Date.now());
		});
		from.on("end", () => setTimeout(() => to.end(), oneWay + 1));
		from.on("error", () => to.destroy());
	};
	const server = createServer((client) => {
		const up = connect(target, "127.0.0.1");
		// The handshake's SYN/SYN-ACK: one RTT before the client may send.
		client.pause();
		setTimeout(() => {
			client.resume();
			pipe(client, up, true);
			pipe(up, client, false);
		}, oneWay * 2);
	});
	return new Promise<typeof server>((ok) =>
		server.listen(PROXY_PORT, "127.0.0.1", () => ok(server)),
	);
}

export async function openPerfContext(
	profile: "desktop" | "phone",
	{
		baseURL,
		ignoreHTTPSErrors = false,
		marksScript,
	}: { baseURL: string; ignoreHTTPSErrors?: boolean; marksScript: string },
) {
	const browser = await (profile === "desktop" ? chromium : webkit).launch();
	const context = await browser.newContext({
		...(profile === "desktop"
			? { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }
			: devices["iPhone 13 Mini"]),
		baseURL,
		ignoreHTTPSErrors,
		serviceWorkers: "allow",
	});
	await context.addInitScript(marksScript);
	return { browser, context };
}

export const waitForSwActive = (page: Page) =>
	page
		.waitForFunction(
			async () => Boolean((await navigator.serviceWorker?.ready)?.active),
			undefined,
			{ timeout: 20_000 },
		)
		.catch(() => {});

export async function failWithPerfDebug(
	page: Page,
	prefix: string,
	profile: string,
	err: unknown,
): Promise<never> {
	await page.screenshot({
		path: `${process.env.LISTPERF_DEBUG ?? "/tmp"}/${prefix}-${profile}.png`,
	});
	console.error(
		await page.evaluate(() =>
			JSON.stringify((window as unknown as { __marks: unknown }).__marks),
		),
	);
	throw err;
}

export const median = (xs: number[]) => {
	const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
	return s.length ? s[Math.floor(s.length / 2)]! : Number.NaN;
};

export function groupBy<T>(items: T[], keyOf: (item: T) => string) {
	const groups = new Map<string, T[]>();
	for (const it of items) {
		const k = keyOf(it);
		groups.set(k, [...(groups.get(k) ?? []), it]);
	}
	return groups;
}

export function printWaterfall(
	label: string,
	requests: Array<{ name: string; start: number; end: number }>,
	keep: (q: { name: string; start: number; end: number }) => boolean,
	limit: number,
) {
	console.log(`\n${label}`);
	for (const q of requests.filter(keep).slice(0, limit)) {
		console.log(
			`  ${String(q.start).padStart(5)} → ${String(q.end).padStart(5)}  ${q.name.slice(0, 70)}`,
		);
	}
}
