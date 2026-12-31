import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { launch } from "@e2e-dev/core";
import { surfaceOf, web } from "@e2e-dev/web/engine";

const slow = process.argv.includes("--slow");

function freePort(): Promise<number> {
	return new Promise((ok) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			s.close(() => ok(typeof a === "object" && a ? a.port : 0));
		});
	});
}

const port = await freePort();
const control = await freePort();
const daemon = spawn(
	process.execPath,
	[resolve(import.meta.dirname, "../e2e/real/daemon.ts")],
	{
		env: {
			...process.env,
			PULSAR_REAL_PORT: String(port),
			PULSAR_REAL_CONTROL_PORT: String(control),
			PULSAR_NO_SCAN: "1",
		},
		stdio: "ignore",
	},
);
const base = `http://127.0.0.1:${port}`;
for (let i = 0; ; i++) {
	try {
		if ((await fetch(`${base}/api/v1/hello`)).ok) break;
	} catch {}
	if (i > 200) throw new Error("daemon did not start");
	await new Promise((r) => setTimeout(r, 100));
}
const hello = (await (await fetch(`${base}/api/v1/hello`)).json()) as {
	machineId: string;
};

const engine = web();
const host = await launch(engine, { app: { url: base } });
try {
	const session = await host.newSession();
	try {
		const pwBrowser = surfaceOf(engine)?.context().browser();
		if (!pwBrowser) throw new Error("could not access browser instance");
		for (const sw of ["block", "allow"] as const) {
			const context = await pwBrowser.newContext({ serviceWorkers: sw });
			const page = await context.newPage();
			const cdp = await context.newCDPSession(page);
			await cdp.send("Network.enable");
			if (slow)
				await cdp.send("Network.emulateNetworkConditions", {
					offline: false,
					latency: 400,
					downloadThroughput: 50_000,
					uploadThroughput: 50_000,
				});
			let bytes = 0;
			let requests = 0;
			const pending: Promise<void>[] = [];
			context.on("requestfinished", (req) => {
				if (new URL(req.url()).pathname.startsWith("/api/")) return;
				pending.push(
					(async () => {
						const res = await req.response();
						if (!res || res.fromServiceWorker()) return;
						const sizes = await req.sizes();
						bytes += sizes.responseBodySize + sizes.responseHeadersSize;
						requests++;
					})(),
				);
			});
			const machine = page.locator(`[data-node="m:${hello.machineId}"]`);
			const run = async (label: string, go: () => Promise<unknown>) => {
				bytes = 0;
				requests = 0;
				const t0 = Date.now();
				await go();
				await machine.waitFor({ timeout: 120_000 });
				const ms = Date.now() - t0;
				await page.waitForTimeout(1500);
				await Promise.all(pending.splice(0));
				console.log(
					`${`sw ${sw}`.padEnd(9)} ${label.padEnd(9)} ${(bytes / 1024).toFixed(1).padStart(7)} KB in ${String(requests).padStart(2)} requests, app in ${ms} ms`,
				);
			};
			await run("cold", () => page.goto(`${base}/`));
			await run("reload", () => page.reload());
			await run("reload 2", () => page.reload());
			await context.close();
		}
	} finally {
		await session.close();
	}
} finally {
	await host.close();
	daemon.kill();
}
