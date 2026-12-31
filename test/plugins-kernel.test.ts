import { afterEach, describe, expect, test } from "bun:test";
import {
	defineExtensionPoint,
	definePlugin,
	defineService,
	MESSAGE_HOOK,
} from "../src/plugin-sdk.ts";
import {
	readPluginsFileAsync,
	writePluginsFileAsync,
} from "../src/plugins/config.ts";
import {
	agentClient,
	operator,
	registration,
	rejectionOf,
	startDaemon,
	until,
} from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const ITEM_POINT = defineExtensionPoint<string>("test.items");
const GREETER = defineService<{ greet(name: string): string }>("test.greeter");

describe("PluginKernel microkernel", () => {
	test("extension points and services work regardless of load order and tear down symmetrically", async () => {
		const seenItems: string[][] = [];
		const greets: string[] = [];
		let consumerCleanups = 0;

		const consumer = definePlugin({
			id: "consumer",
			daemon(ctx) {
				ctx.observe(ITEM_POINT, (entries) => {
					seenItems.push(entries.map((e) => e.value));
				});
				ctx.use(GREETER, (svc) => {
					greets.push(svc.greet("world"));
					return () => {
						consumerCleanups++;
					};
				});
			},
		});

		const provider = definePlugin({
			id: "provider",
			daemon(ctx) {
				ctx.contribute(ITEM_POINT, "alpha");
				ctx.service(GREETER, { greet: (name) => `hello ${name}` });
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [consumer, provider],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		expect(seenItems.at(-1)).toEqual(["alpha"]);
		expect(greets).toEqual(["hello world"]);

		await d.daemon.plugins.disable("provider");
		expect(seenItems.at(-1)).toEqual([]);
		expect(consumerCleanups).toBe(1);

		await d.daemon.plugins.enable("provider");
		expect(seenItems.at(-1)).toEqual(["alpha"]);
		expect(greets).toEqual(["hello world", "hello world"]);
	});

	test("error isolation and requires enforcement never crash the daemon", async () => {
		const broken = definePlugin({
			id: "broken",
			daemon() {
				throw new Error("boom");
			},
		});
		const needy = definePlugin({
			id: "needy",
			requires: ["broken"],
			daemon() {},
		});
		const healthy = definePlugin({
			id: "healthy",
			daemon() {},
		});

		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [broken, needy, healthy],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		const list = new Map(d.daemon.plugins.list().map((p) => [p.id, p]));
		expect(list.get("broken")?.status.state).toBe("failed");
		expect(list.get("needy")?.status.state).toBe("failed");
		expect(list.get("healthy")?.status.state).toBe("active");
	});

	test("unified EventBus tap, send, MESSAGE_HOOK modify/reject, RPC auth, and job disposal", async () => {
		const events: string[] = [];
		let jobRuns = 0;

		const watcher = definePlugin({
			id: "watcher",
			daemon(ctx) {
				ctx.pulsar.on("agent", (ev) => {
					const e = ev as { action: string };
					events.push(`agent:${e.action}`);
				});
				ctx.pulsar.on("plugin:watcher:ping", (ev) => {
					events.push(`ping:${String((ev as { v: number }).v)}`);
				});
				ctx.contribute(MESSAGE_HOOK, (msg) => {
					if (msg.body.includes("FORBIDDEN")) {
						return { action: "reject", reason: "blocked by watcher" };
					}
					if (msg.body.includes("TAGME")) {
						return { action: "modify", body: `${msg.body} [tagged]` };
					}
					return { action: "allow" };
				});
				ctx.rpc.handle("ping", (p) => {
					ctx.pulsar.emit("ping", { v: Number(p.v ?? 1) });
					return { ok: true, v: p.v ?? 1 };
				});
				ctx.rpc.handle("agent-ok", () => ({ ok: true }), { access: "agent" });
				ctx.jobs.every(
					"heartbeat",
					25,
					() => {
						jobRuns++;
					},
					{ runNow: true },
				);
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [watcher],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		const op = await operator();
		const a = await agentClient(registration({ sessionId: "p-a" }));
		cleanups.push(async () => {
			op.close();
			a.client.close();
		});

		await until(() => events.includes("agent:join"));

		// Operator can invoke plugin RPC and trigger plugin event on unified bus.
		expect(await op.call("plugin.watcher.ping", { v: 7 })).toEqual({
			ok: true,
			v: 7,
		});
		expect(events).toContain("ping:7");

		// Agent cannot call operator-only RPC or plugins.disable.
		expect(
			(
				(await rejectionOf(a.client.call("plugin.watcher.ping", {}))) as {
					code?: string;
				}
			).code,
		).toBe("forbidden");
		expect(
			(
				(await rejectionOf(
					a.client.call("plugins.disable", { id: "watcher" }),
				)) as {
					code?: string;
				}
			).code,
		).toBe("forbidden");
		// Agent CAN call access: "agent" RPC.
		expect(await a.client.call("plugin.watcher.agent-ok", {})).toEqual({
			ok: true,
		});

		// MESSAGE_HOOK modifies and rejects messages.
		const sent = await op.call<{ message: { body: string } }>("send", {
			to: `agent:${a.agent.id}`,
			body: "hello TAGME",
		});
		expect(sent.message.body).toBe("hello TAGME [tagged]");

		expect(
			(
				(await rejectionOf(
					op.call("send", {
						to: `agent:${a.agent.id}`,
						body: "this is FORBIDDEN",
					}),
				)) as { code?: string }
			).code,
		).toBe("forbidden");

		// Job cancels cleanly on disable.
		await until(() => jobRuns >= 2);
		await d.daemon.plugins.disable("watcher");
		const frozen = jobRuns;
		await new Promise((r) => setTimeout(r, 80));
		expect(jobRuns).toBe(frozen);
	});

	test("plugin cleanup clears its timeout timer when disposer finishes quickly", async () => {
		const logs: string[] = [];
		const fast = definePlugin({
			id: "fast-cleanup",
			daemon() {
				return async () => {};
			},
		});
		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [fast],
				stopTimeoutMs: 40,
				log: (line) => logs.push(line),
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		await d.daemon.plugins.disable("fast-cleanup");
		await new Promise((r) => setTimeout(r, 80));
		expect(logs.some((l) => l.includes("plugin cleanup timed out"))).toBe(
			false,
		);
	});

	test("plugins that need another plugin stop and start with it", async () => {
		const log: string[] = [];
		const make = (id: string, requires: string[]) =>
			definePlugin({
				id,
				requires,
				daemon() {
					log.push(`+${id}`);
					return () => void log.push(`-${id}`);
				},
			});
		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [
					make("top", ["middle"]),
					make("middle", ["base"]),
					make("base", []),
				],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		const take = () => log.splice(0);
		const up = ["+base", "+middle", "+top"];
		const down = ["-top", "-middle", "-base"];
		expect(take()).toEqual(up);
		await d.daemon.plugins.disable("base");
		expect(take()).toEqual(down);
		const top = d.daemon.plugins.list().find((p) => p.id === "top");
		expect(top?.status).toMatchObject({
			state: "failed",
			error: 'required plugin "middle" is not active',
		});
		await d.daemon.plugins.enable("base");
		expect(take()).toEqual(up);
		await d.daemon.plugins.reload("base");
		expect(take()).toEqual([...down, ...up]);
		await d.daemon.plugins.disable("top");
		await d.daemon.plugins.disable("base");
		await d.daemon.plugins.enable("base");
		expect(take()).toEqual([...down, "+base", "+middle"]);
	});

	test("a plugin turned off in plugins.json stops when another plugin is reloaded", async () => {
		const plugin = (id: string) =>
			definePlugin({
				id,
				daemon(ctx) {
					ctx.contribute(ITEM_POINT, id);
				},
			});
		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [plugin("first"), plugin("second")],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		const { plugins } = d.daemon;
		const running = () =>
			plugins
				.getContributions(ITEM_POINT)
				.map((c) => c.value)
				.sort();
		const states = () =>
			Object.fromEntries(
				plugins
					.list()
					.filter((p) => ["first", "second"].includes(p.id))
					.map((p) => [p.id, p.status.state]),
			);
		expect(running()).toEqual(["first", "second"]);

		const file = await readPluginsFileAsync();
		file.plugins.second = { enabled: false };
		await writePluginsFileAsync(file);
		await plugins.reload("first");
		expect(states()).toEqual({ first: "active", second: "disabled" });
		expect(running()).toEqual(["first"]);
	});

	test("a plugin turned on in plugins.json starts when another plugin changes", async () => {
		const plugin = (id: string, requires?: string[]) =>
			definePlugin({
				id,
				...(requires ? { requires } : {}),
				daemon(ctx) {
					ctx.contribute(ITEM_POINT, id);
				},
			});
		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "mesh"],
				inlinePlugins: [
					plugin("top", ["base"]),
					plugin("base"),
					plugin("other"),
				],
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});
		const { plugins } = d.daemon;
		const running = () =>
			plugins
				.getContributions(ITEM_POINT)
				.map((c) => c.value)
				.sort();
		const setOnDisk = async (enabled: boolean) => {
			const file = await readPluginsFileAsync();
			file.plugins.top = { enabled };
			file.plugins.base = { enabled };
			await writePluginsFileAsync(file);
		};
		for (const change of ["reload", "enable", "disable"] as const) {
			await setOnDisk(false);
			await plugins.reload("other");
			expect(running()).toEqual(["other"]);
			await setOnDisk(true);
			await plugins[change]("other");
			expect(running()).toEqual(
				change === "disable" ? ["base", "top"] : ["base", "other", "top"],
			);
		}

		await setOnDisk(false);
		await plugins.enable("other");
		await setOnDisk(true);
		await plugins.enable("base");
		expect(running()).toEqual(["base", "other", "top"]);

		await plugins.stop();
		expect(running()).toEqual([]);
		expect(plugins.list().map((p) => p.status.state)).not.toContain("active");
	});
});
