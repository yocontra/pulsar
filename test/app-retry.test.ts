import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Tailnet, TailnetStatus } from "../src/federation/tailnet.ts";
import type { RemoteApp, RemoteOptions } from "../src/http/start.ts";
import { TailscaleNotReady, watchAddresses } from "../src/http/start.ts";
import { takeOver } from "../src/run-daemon.ts";
import { appWaitingLine } from "../src/setup/mesh-doctor.ts";
import type { HttpTransport } from "../src/transport/http.ts";
import type { AppStatus } from "../src/types.ts";
import { operator, startDaemon, until } from "./helpers.ts";

function fakeTailscale() {
	const ts = {
		up: false,
		ips: ["100.64.0.1"],
		tries: 0,
		open: 0,
		maxOpen: 0,
		running: 0,
		maxRunning: 0,
		onAddressesChanged: null as ((ips: string[]) => void) | null,
		async startRemote(
			_s: unknown,
			_c: unknown,
			opts: RemoteOptions,
		): Promise<RemoteApp> {
			ts.tries++;
			ts.running++;
			ts.maxRunning = Math.max(ts.maxRunning, ts.running);
			try {
				await new Promise((r) => setTimeout(r, 5));
				if (!ts.up)
					throw new TailscaleNotReady(
						"Tailscale is not running or not logged in (backend state Stopped)",
					);
				ts.onAddressesChanged = opts.onAddressesChanged ?? null;
				ts.open++;
				ts.maxOpen = Math.max(ts.maxOpen, ts.open);
				const hosts = [...ts.ips];
				return {
					transport: {
						url: `https://node.example.ts.net:7337/ on ${hosts.join(",")}`,
					} as unknown as HttpTransport,
					hosts,
					close: async () => {
						ts.open--;
					},
				};
			} finally {
				ts.running--;
			}
		},
	};
	return ts;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});
async function daemonWith(serviceMode: boolean) {
	const ts = fakeTailscale();
	const d = await startDaemon({
		serviceMode,
		remote: { mode: "tailscale", port: 7337 },
		startRemote: ts.startRemote,
		appRetryMs: () => 20,
	});
	cleanups.push(async () => {
		await d.daemon.stop();
		d.cleanup();
	});
	return { ...d, ts };
}
async function statusApp(): Promise<{ service: boolean; app: AppStatus }> {
	const client = await operator();
	try {
		return await client.call("status");
	} finally {
		client.close();
	}
}

describe("serving the app & Tailscale retries", () => {
	for (const serviceMode of [true, false]) {
		test(`${serviceMode ? "service" : "on-demand"} daemon retries and serves once Tailscale is up`, async () => {
			const { daemon, ts } = await daemonWith(serviceMode);
			await until(() => ts.tries >= 3);
			const waiting = await statusApp();
			expect([
				waiting.service,
				daemon.idleTooLong(Date.now() + 24 * 3600_000),
			]).toEqual([serviceMode, false]);
			expect(waiting.app).toMatchObject({
				state: "retrying",
				tailscale: true,
				error: expect.stringContaining("Tailscale is not running"),
			});

			ts.up = true;
			await until(() => daemon.appStatus().state === "serving");
			expect((await statusApp()).app).toEqual({
				state: "serving",
				url: "https://node.example.ts.net:7337/ on 100.64.0.1",
				hosts: ["100.64.0.1"],
			});
			const tries = ts.tries;
			await new Promise((r) => setTimeout(r, 100));
			expect([ts.tries, ts.maxRunning, ts.open]).toEqual([tries, 1, 1]);
		});
	}

	test("reloads on address changes, pauses canAnswer while retrying & respects stop", async () => {
		const r1 = await daemonWith(true);
		r1.ts.up = true;
		await until(() => r1.daemon.appStatus().state === "serving");
		r1.ts.ips = ["100.64.0.9"];
		r1.ts.onAddressesChanged?.(["100.64.0.9"]);
		r1.ts.onAddressesChanged?.(["100.64.0.9"]);
		await until(() => {
			const app = r1.daemon.appStatus();
			return app.state === "serving" && app.hosts[0] === "100.64.0.9";
		});
		expect([r1.ts.open, r1.ts.maxOpen, r1.ts.maxRunning]).toEqual([1, 1, 1]);

		const r2 = await daemonWith(false);
		spyOn(r2.daemon.service.passkeys, "any").mockReturnValue(true);
		expect(r2.daemon.service.approvals.canAnswer()).toBe(false);
		r2.ts.up = true;
		await until(() => r2.daemon.appStatus().state === "serving");
		expect(r2.daemon.service.approvals.canAnswer()).toBe(true);
		r2.ts.up = false;
		r2.ts.onAddressesChanged?.(["100.64.0.9"]);
		await until(() => r2.daemon.appStatus().state === "retrying");
		expect([r2.ts.open, r2.daemon.service.approvals.canAnswer()]).toEqual([
			0,
			false,
		]);
		r2.ts.ips = ["100.64.0.9"];
		r2.ts.up = true;
		await until(() => r2.daemon.appStatus().state === "serving");
		expect([r2.ts.open, r2.daemon.service.approvals.canAnswer()]).toEqual([
			1,
			true,
		]);
		await r2.daemon.stop();
		expect(r2.daemon.service.approvals.canAnswer()).toBe(false);

		const ts = fakeTailscale();
		ts.up = true;
		const gate = Promise.withResolvers<void>();
		const { daemon, cleanup } = await startDaemon({
			remote: { mode: "tailscale", port: 7337 },
			startRemote: async (...a) => {
				await gate.promise;
				return ts.startRemote(...a);
			},
		});
		try {
			const stopping = daemon.stop();
			expect(daemon.stop()).toBe(stopping);
			gate.resolve();
			await stopping;
			expect([ts.tries, ts.open]).toEqual([1, 0]);
		} finally {
			gate.resolve();
			await daemon.stop();
			cleanup();
		}

		const r3 = await daemonWith(true);
		await until(() => r3.ts.tries >= 2);
		await r3.daemon.stop();
		const tries = r3.ts.tries;
		await new Promise((r) => setTimeout(r, 100));
		expect(r3.ts.tries).toBe(tries);

		const off = await startDaemon({ serviceMode: false });
		cleanups.push(async () => {
			await off.daemon.stop();
			off.cleanup();
		});
		expect(off.daemon.appStatus()).toEqual({ state: "off" });
	}, 15_000);
});

test("appWaitingLine, watchAddresses & socket takeOver", async () => {
	const now = Date.parse("2026-11-23T01:34:00Z");
	expect(
		appWaitingLine(
			{
				state: "retrying",
				error:
					"Tailscale is not running or not logged in (backend state Stopped)",
				tailscale: true,
				attempt: 3,
				since: Date.parse("2026-11-23T01:33:45Z"),
				retryAt: now + 5_000,
			},
			now,
		),
	).toBe(
		"the app is not served because Tailscale was not ready: Tailscale is not running or not logged in (backend state Stopped); the daemon keeps retrying, next try in 5 s (3 tries since 2026-11-23T01:33:45.000Z)",
	);
	expect(
		appWaitingLine({
			state: "retrying",
			error: "HTTPS certificates are off",
			tailscale: false,
			attempt: 1,
			since: 0,
			retryAt: 0,
		}),
	).toStartWith(
		"the app is not served: HTTPS certificates are off; the daemon keeps retrying, next try in 0 s (1 try since",
	);
	expect([
		appWaitingLine({ state: "off" }),
		appWaitingLine({ state: "serving", url: "https://x/", hosts: [] }),
	]).toEqual([null, null]);

	let ips: string[] | undefined = ["100.64.0.1", "fd7a::1"];
	const tn: Tailnet = {
		async status(): Promise<TailnetStatus | null> {
			if (!ips) return null;
			return {
				self: {
					nodeId: "n1",
					name: "studio",
					dnsName: "studio.tail1234.ts.net",
					userId: "7",
					login: "me@example.com",
					tags: [],
					online: true,
					ownerLogin: "me@example.com",
					...(ips.length ? { ips } : {}),
				},
				peers: [],
			};
		},
		fetch: () => Promise.reject(new Error("unused")),
	};
	const changes: string[][] = [];
	const watched = watchAddresses(tn, ["fd7a::1", "100.64.0.1"], (x) =>
		changes.push(x),
	);
	expect((await watched.status())?.self.name).toBe("studio");
	ips = undefined;
	await watched.status();
	ips = [];
	await watched.status();
	expect(changes).toEqual([]);
	ips = ["100.64.0.9", "fd7a::1"];
	await watched.status();
	expect(changes).toEqual([["100.64.0.9", "fd7a::1"]]);

	const dSvc = await startDaemon({ serviceMode: true });
	cleanups.push(async () => {
		await dSvc.daemon.stop();
		dSvc.cleanup();
	});
	expect(
		await takeOver(
			async () => false,
			async () => null,
			{ timeoutMs: 2000, pollMs: 10 },
		),
	).toBe("refused");

	const dStop = await startDaemon();
	await dStop.daemon.stop();
	cleanups.push(async () => dStop.cleanup());
	let failClaims = 0;
	expect(
		await takeOver(
			async () => {
				failClaims++;
				return false;
			},
			async () => 4242,
			{ timeoutMs: 300, pollMs: 10 },
		),
	).toBe("failed");
	expect(failClaims).toBeGreaterThan(5);
	let okClaims = 0;
	expect(
		await takeOver(
			async () => ++okClaims >= 4,
			async () => null,
			{ timeoutMs: 5000, pollMs: 10 },
		),
	).toBe("claimed");
	expect(okClaims).toBe(4);
});
