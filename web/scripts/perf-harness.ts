import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { launch } from "@e2e-dev/core";
import { surfaceOf, web } from "@e2e-dev/web/engine";
import {
	DESKTOP_VIEWPORT,
	IOS_VIEWPORT,
	IPHONE_13_MINI_UA,
} from "../e2e/services.ts";

export type PerfPage = ReturnType<
	NonNullable<ReturnType<typeof surfaceOf>>["page"]
>;

export const arg = (name: string, fallback: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1]! : fallback;
};

export const DAEMON_PORT = 47000 + Math.floor(Math.random() * 900);
const PROXY_PORT = DAEMON_PORT + 950;
const TLS_PORT = DAEMON_PORT + 2;

export const RTT = Number(arg("rtt", "150"));
export const RUNS = Number(arg("runs", "3"));
export const ONLY = arg("only", "");
const OUT = arg("out", "");
const TLS = process.argv.includes("--tls");

function startDaemon(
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

function startProxy(oneWay: number, target = DAEMON_PORT) {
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

/** Runs `run` against a real daemon behind a proxy that adds the round trip. */
export async function withDaemon(
	run: () => Promise<void>,
	{ h1 = false, env = {} }: { h1?: boolean; env?: Record<string, string> } = {},
) {
	const daemon = await startDaemon({
		...env,
		...(TLS && {
			PULSAR_REAL_TLS_PORT: String(TLS_PORT),
			PULSAR_REAL_TLS_HOSTS: `localhost:${PROXY_PORT}`,
			PULSAR_REAL_TLS_H1: h1 ? "1" : "0",
		}),
	});
	const proxy = await startProxy(RTT / 2, TLS ? TLS_PORT : DAEMON_PORT);
	try {
		await run();
	} finally {
		proxy.close();
		daemon.kill("SIGTERM");
	}
}

export async function openPerfContext(
	profile: "desktop" | "phone",
	marksScript: string,
) {
	const baseURL = TLS
		? `https://localhost:${PROXY_PORT}`
		: `http://127.0.0.1:${PROXY_PORT}`;
	const engine = web({
		browser: profile === "desktop" ? "chromium" : "webkit",
		viewport: profile === "desktop" ? DESKTOP_VIEWPORT : IOS_VIEWPORT,
	});
	const host = await launch(engine, { app: { url: baseURL } });
	const session = await host.newSession();
	const pwBrowser = surfaceOf(engine)?.context().browser();
	if (!pwBrowser) {
		await session.close();
		await host.close();
		throw new Error("could not access browser instance");
	}
	const context = await pwBrowser.newContext({
		...(profile === "desktop"
			? { viewport: DESKTOP_VIEWPORT }
			: {
					viewport: IOS_VIEWPORT,
					deviceScaleFactor: 3,
					userAgent: IPHONE_13_MINI_UA,
					isMobile: true,
					hasTouch: true,
				}),
		baseURL,
		ignoreHTTPSErrors: TLS,
		serviceWorkers: "allow",
	});
	await context.addInitScript(marksScript);
	return {
		context,
		close: async () => {
			await context.close();
			await session.close();
			await host.close();
		},
	};
}

export const waitForSwActive = (page: PerfPage) =>
	page
		.waitForFunction(
			async () => Boolean((await navigator.serviceWorker?.ready)?.active),
			undefined,
			{ timeout: 20_000 },
		)
		.catch(() => {});

export async function failWithPerfDebug(
	page: PerfPage,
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

const median = (xs: number[]) => {
	const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
	return s.length ? s[Math.floor(s.length / 2)]! : Number.NaN;
};

/** The median of one mark, as a table cell. */
export const medianMark = (
	runs: Array<{ marks: Record<string, number> }>,
	name: string,
) => String(median(runs.map((r) => r.marks[name] ?? Number.NaN)));

/** Writes the runs to the `--out` file, if there is one. */
export const writeRuns = (runs: unknown[]) => {
	if (OUT) writeFileSync(OUT, JSON.stringify({ rtt: RTT, runs }, null, 1));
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
