import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Tailnet, TailnetStatus } from "../src/net/tailnet.ts";
import { definePlugin, HTTP_TRANSPORT } from "../src/plugin-sdk.ts";
import { takeOver } from "../src/run-daemon.ts";
import { appWaitingLine } from "../src/setup/mesh-doctor.ts";
import { defaultAppRetryMs, HttpHost } from "../src/transport/host.ts";
import type { HttpTransport } from "../src/transport/http.ts";
import type { RemoteApp, RemoteOptions } from "../src/transport/start.ts";
import { TailscaleNotReady, watchAddresses } from "../src/transport/start.ts";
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
	const ts = fakeTailscale(),
		d = await startDaemon({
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
	test("retries, serves once up, reloads addresses, pauses canAnswer & stops cleanly", async () => {
		const { daemon, ts } = await daemonWith(true);
		await until(() => ts.tries >= 3);
		const waiting = await statusApp();
		expect(waiting.service).toBe(true);
		expect(daemon.idleTooLong(Date.now() + 24 * 3600_000)).toBe(false);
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
		ts.ips = ["100.64.0.9"];
		ts.onAddressesChanged?.(["100.64.0.9"]);
		await until(
			() =>
				(daemon.appStatus() as { hosts?: string[] }).hosts?.[0] ===
				"100.64.0.9",
		);
		expect([ts.open, ts.maxOpen, ts.maxRunning]).toEqual([1, 1, 1]);

		const r2 = await daemonWith(false);
		spyOn(r2.daemon.service.passkeys, "any").mockReturnValue(true);
		expect([
			r2.daemon.idleTooLong(Date.now() + 24 * 3600_000),
			r2.daemon.service.approvals.canAnswer(),
		]).toEqual([false, false]);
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
		await r2.daemon.stop();
		const tries = r2.ts.tries;
		await new Promise((r) => setTimeout(r, 60));
		expect(r2.ts.tries).toBe(tries);
	}, 15_000);
});

test("appWaitingLine, watchAddresses & socket takeOver", async () => {
	const now = Date.parse("2026-11-23T01:34:00Z");
	expect(
		appWaitingLine(
			{
				state: "retrying",
				error: "Tailscale down",
				tailscale: true,
				attempt: 3,
				since: now - 15_000,
				retryAt: now + 5_000,
			},
			now,
		),
	).toBe(
		"the app is not served because Tailscale was not ready: Tailscale down; the daemon keeps retrying, next try in 5 s (3 tries since 2026-11-23T01:33:45.000Z)",
	);

	let ips: string[] | undefined = ["100.64.0.1", "fd7a::1"];
	const tn: Tailnet = {
			status: async (): Promise<TailnetStatus | null> =>
				ips
					? {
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
						}
					: null,
			fetch: () => Promise.reject(new Error("unused")),
		},
		changes: string[][] = [],
		watched = watchAddresses(tn, ["fd7a::1", "100.64.0.1"], (x) =>
			changes.push(x),
		);
	expect((await watched.status())?.self.name).toBe("studio");
	ips = ["100.64.0.9", "fd7a::1"];
	await watched.status();
	expect(changes).toEqual([["100.64.0.9", "fd7a::1"]]);

	// Rebinds after Tailscale goes down and comes back with the SAME IPs.
	const sameIpChanges: string[][] = [];
	let down = false;
	const tn2: Tailnet = {
		status: async (): Promise<TailnetStatus | null> =>
			down
				? null
				: {
						self: {
							nodeId: "n1",
							name: "studio",
							dnsName: "studio.tail1234.ts.net",
							userId: "7",
							login: "me@example.com",
							tags: [],
							online: true,
							ownerLogin: "me@example.com",
							ips: ["100.64.0.1"],
						},
						peers: [],
					},
		fetch: () => Promise.reject(new Error("unused")),
	};
	const watched2 = watchAddresses(tn2, ["100.64.0.1"], (x) =>
		sameIpChanges.push(x),
	);
	await watched2.status();
	expect(sameIpChanges).toEqual([]);
	down = true;
	await watched2.status();
	down = false;
	await watched2.status();
	expect(sameIpChanges).toEqual([["100.64.0.1"]]);
	expect(defaultAppRetryMs(20)).toBeLessThanOrEqual(30_000);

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
	await dSvc.daemon.stop();

	let okClaims = 0;
	expect(
		await takeOver(
			async () => ++okClaims >= 3,
			async () => null,
			{ timeoutMs: 5000, pollMs: 10 },
		),
	).toBe("claimed");
});

test("a transport plugin that reloads during its start is served by the new copy", async () => {
	const log: string[] = [];
	const opened = Promise.withResolvers<void>();
	const provider = (name: string, wait?: Promise<void>) => ({
		id: "mesh",
		priority: 1,
		mode: "remote" as const,
		start: async () => {
			log.push(`start ${name}`);
			await wait;
			return {
				url: name,
				hosts: [],
				port: 1,
				close: async () => void log.push(`close ${name}`),
			};
		},
	});
	let current = [{ pluginId: "mesh", value: provider("old", opened.promise) }];
	const host = new HttpHost({
		service: {},
		plugins: {
			setOnChanged() {},
			wantsHttp: () => false,
			closeAllStreams() {},
		},
		kernel: { getContributions: () => current, observePoint: () => () => {} },
	} as unknown as ConstructorParameters<typeof HttpHost>[0]);
	const first = host.start();
	await until(() => log.length === 1);
	current = [];
	const removed = host.reconcile();
	current = [{ pluginId: "mesh", value: provider("new") }];
	const added = host.reconcile();
	opened.resolve();
	await Promise.all([first, removed, added]);
	expect(log).toEqual(["start old", "close old", "start new"]);
	expect(host.appStatus()).toMatchObject({ state: "serving", url: "new" });
	await host.close();
});

test("a new transport starts with its own retry delay and start time", async () => {
	const attempts: Record<string, number[]> = { broken: [], next: [] };
	const failing = (id: string, priority: number) =>
		definePlugin({
			id,
			daemon(ctx) {
				ctx.contribute(HTTP_TRANSPORT, {
					id,
					priority,
					mode: "remote",
					retryMs: (attempt) => {
						attempts[id]!.push(attempt);
						return id === "broken" ? 20 : 60_000;
					},
					start: async () => {
						throw new Error(`${id} is down`);
					},
				});
			},
		});
	const d = await startDaemon({
		http: { port: 0 },
		plugins: {
			disableBuiltins: ["web", "mesh"],
			inlinePlugins: [failing("broken", 200), failing("next", 100)],
		},
	});
	cleanups.push(async () => {
		await d.daemon.stop();
		d.cleanup();
	});
	await until(() => attempts.broken!.length >= 3);
	const switched = Date.now();
	await d.daemon.plugins.disable("broken");
	await until(() => attempts.next!.length > 0);
	expect(attempts.next).toEqual([0]);
	await until(() => d.daemon.appStatus().state === "retrying");
	const app = d.daemon.appStatus();
	if (app.state !== "retrying") throw new Error("expected retrying");
	expect(app.attempt).toBe(1);
	expect(app.since).toBeGreaterThanOrEqual(switched);
});
