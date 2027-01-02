import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { nextCronRun, validateCronExpr } from "../src/service/cron.ts";
import { LanesService } from "../src/service/lanes.ts";
import { SchedulesService } from "../src/service/schedules.ts";
import { WorkflowsService } from "../src/service/workflows.ts";
import { Store } from "../src/store.ts";
import { startDaemon, until, withEnv, withTempDir } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const pause = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const call = (c: Client, name: string, args: Record<string, unknown>) =>
	c
		.callTool({ name, arguments: args })
		.then((r) =>
			(r as { content: Array<{ text?: string }> }).content
				.map((x) => x.text ?? "")
				.join("\n"),
		);

describe("lanes, workflows, schedules, HTTP auth & MCP tools", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	async function withMcp(
		fn: (spawn: (id: string) => Promise<Client>) => Promise<void>,
	) {
		const { daemon, home, cleanup } = await startDaemon();
		const clients: Client[] = [];
		cleanups.push(async () => {
			for (const c of clients) await c.close().catch(() => {});
			await daemon.stop();
			cleanup();
		});
		await fn(async (sessionId: string) => {
			const c = new Client({ name: "lanes-test", version: "0.0.0" });
			await c.connect(
				new StdioClientTransport({
					command: "node",
					// The test runs unbundled TypeScript on supported Node releases.
					args: ["--experimental-strip-types", CLI, "mcp"],
					cwd: tmpdir(),
					env: {
						...(process.env as Record<string, string>),
						PULSAR_HOME: home,
						PULSAR_HARNESS: "codex",
						PULSAR_SESSION_ID: sessionId,
					},
					stderr: "ignore",
				}),
			);
			clients.push(c);
			return c;
		});
	}

	test("cron, LanesService DAG/leases/retries, WorkflowsService & SchedulesService", async () => {
		expect(() => validateCronExpr("65 * * * *")).toThrow();
		const base = new Date(2026, 2, 16, 10, 12, 30, 0).getTime();
		expect(new Date(nextCronRun("*/5 * * * *", base)).getMinutes()).toBe(15);
		expect(nextCronRun("@every 30s", base)).toBe(base + 30_000);

		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store, now: () => now });
		expect(() =>
			lanes.create({
				slug: "cyc",
				title: "C",
				tasks: [
					{ id: "a", title: "A", deps: ["b"] },
					{ id: "b", title: "B", deps: ["a"] },
				],
			}),
		).toThrow(/cycle/i);

		lanes.create({
			slug: "auth-rollout",
			title: "Auth Rollout",
			tasks: [
				{ id: "schema", title: "Migrate", priority: 10, maxAttempts: 2 },
				{
					id: "api",
					title: "API",
					deps: ["schema"],
					priority: 8,
					maxAttempts: 2,
				},
				{ id: "ui", title: "UI", deps: ["api"], priority: 5, maxAttempts: 2 },
			],
		});
		const [w1, w2] = [
			{ id: "agent:a1", name: "worker-1" },
			{ id: "agent:a2", name: "worker-2" },
		];
		const winners = (
			await Promise.all([
				Promise.resolve().then(() =>
					lanes.claim("auth-rollout", w1, { leaseSec: 30 }),
				),
				Promise.resolve().then(() =>
					lanes.claim("auth-rollout", w2, { leaseSec: 30 }),
				),
			])
		).filter(Boolean);
		expect(winners).toHaveLength(1);
		const authOf = (c: NonNullable<ReturnType<typeof lanes.claim>>) => ({
			epoch: c.claimEpoch ?? 1,
			token: c.claimToken,
		});
		now += 20_000;
		expect(
			lanes.heartbeat("schema", winners[0]!.ownerId, 60, authOf(winners[0]!))
				.leaseUntil,
		).toBe(now + 60_000);
		now += 120_000;
		expect(lanes.reclaimExpired(now).requeued).toEqual(["schema"]);
		const c2 = lanes.claim("auth-rollout", w2);
		expect(c2?.id).toBe("schema");
		expect(
			lanes.complete("schema", "agent:a2", "Applied", authOf(c2!)).status,
		).toBe("done");
		const c3 = lanes.claim("auth-rollout", w1);
		expect(c3?.id).toBe("api");
		expect(lanes.fail("api", "agent:a1", "flaky", authOf(c3!)).status).toBe(
			"pending",
		);
		const c4 = lanes.claim("auth-rollout", w1);
		expect(c4?.id).toBe("api");
		expect(lanes.fail("api", "agent:a1", "perm", authOf(c4!)).status).toBe(
			"failed",
		);
		expect(lanes.requeue("api")).toMatchObject({
			status: "pending",
			attempts: 0,
		});
		expect(lanes.cancel("ui").status).toBe("cancelled");

		const schedules = new SchedulesService({
			store,
			now: () => now,
			execute: async (s) =>
				s.target.startsWith("agent:") && s.skipIfBusy
					? { status: "skipped", detail: "Busy" }
					: { status: "ok", detail: "ok" },
		});
		const sWf = schedules.create({
			name: "Wf",
			kind: "cron",
			expr: "@every 60s",
			target: "workflow:release-check",
			prompt: "Check",
		});
		const sAg = schedules.create({
			name: "Ag",
			kind: "heartbeat",
			intervalSec: 30,
			target: "agent:worker-1",
			prompt: "Ping",
			skipIfBusy: true,
		});
		expect(schedules.pause(sAg.id)).toMatchObject({
			status: "paused",
			nextRunAt: null,
		});
		expect(schedules.resume(sAg.id)).toMatchObject({
			status: "active",
			nextRunAt: now + 30_000,
		});
		expect((await schedules.trigger(sWf.id)).status).toBe("ok");
		now += 65_000;
		const ticks = await schedules.tick(now);
		expect(ticks.find((r) => r.scheduleId === sAg.id)?.status).toBe("skipped");

		await withTempDir("pulsar-wf-", async (home) => {
			const prev = process.env.PULSAR_HOME;
			process.env.PULSAR_HOME = home;
			try {
				const wf = new WorkflowsService({ store });
				await expect(wf.save("../evil", "x")).rejects.toThrow(
					/Invalid workflow name/,
				);
				const saved = await wf.save(
					"release-check",
					'console.log("TARGET=" + JSON.parse(process.env.PULSAR_WORKFLOW_ARGS ?? "{}").target);',
				);
				if (process.platform !== "win32")
					expect(statSync(saved.path).mode & 0o777).toBe(0o600);
				expect(
					await wf.run(
						"release-check",
						{ target: "main" },
						{ triggeredBy: "test" },
					),
				).toMatchObject({
					status: "ok",
					exitCode: 0,
					stdout: expect.stringContaining("TARGET=main"),
				});
			} finally {
				if (prev === undefined) delete process.env.PULSAR_HOME;
				else process.env.PULSAR_HOME = prev;
			}
		});
	});

	test("cron times always move forward when the clock falls back", () => {
		const tz = process.env.TZ;
		process.env.TZ = "America/Los_Angeles";
		try {
			const at = (iso: string) => Date.parse(iso);
			const next = (expr: string, iso: string) =>
				new Date(nextCronRun(expr, at(iso))).toISOString();
			expect(next("*/5 * * * *", "2026-11-01T09:31:00Z")).toBe(
				"2026-11-01T09:35:00.000Z",
			);
			expect(next("*/5 * * * *", "2026-11-01T08:56:00Z")).toBe(
				"2026-11-01T09:00:00.000Z",
			);
			// A daily time in the repeated hour runs once.
			expect(next("30 1 * * *", "2026-11-01T08:00:00Z")).toBe(
				"2026-11-01T08:30:00.000Z",
			);
			expect(next("30 1 * * *", "2026-11-01T08:30:00Z")).toBe(
				"2026-11-02T09:30:00.000Z",
			);
			expect(next("30 9 * * *", "2026-11-01T08:30:00Z")).toBe(
				"2026-11-01T17:30:00.000Z",
			);
			expect(next("30 3 * * *", "2026-03-08T09:00:00Z")).toBe(
				"2026-03-08T10:30:00.000Z",
			);
		} finally {
			if (tz === undefined) delete process.env.TZ;
			else process.env.TZ = tz;
		}
	});

	test("the cron error names the period that was searched", () => {
		const after = new Date(2028, 2, 1).getTime();
		expect(new Date(nextCronRun("0 0 29 2 *", after)).getFullYear()).toBe(2032);
		expect(() => nextCronRun("0 0 30 2 *", after)).toThrow(/within 4 years/);
	});

	function slowSchedules() {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const started: string[] = [];
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const schedules = new SchedulesService({
			store,
			now: () => now,
			execute: async (s) => {
				started.push(s.name);
				if (s.name === "slow") await gate;
				return { status: "ok" };
			},
		});
		const add = (name: string, intervalSec: number) =>
			schedules.create({
				name,
				kind: "heartbeat",
				intervalSec,
				target: "agent:worker",
				prompt: "Ping",
			});
		return {
			schedules,
			started,
			add,
			release,
			forward: (ms: number) => {
				now += ms;
				return now;
			},
		};
	}

	test("a slow schedule does not delay other schedules or undo a pause", async () => {
		const { schedules, started, add, release, forward } = slowSchedules();
		add("slow", 600);
		const quick = add("quick", 610);
		const first = schedules.tick(forward(620_000));
		await pause(5);
		expect(started).toEqual(["slow", "quick"]);
		const second = schedules.tick(forward(610_000));
		await pause(5);
		expect(started).toEqual(["slow", "quick", "quick"]);
		schedules.pause(quick.id);
		release();
		await Promise.all([first, second]);
		expect(schedules.get(quick.id)).toMatchObject({
			status: "paused",
			nextRunAt: null,
		});
	});

	test("a schedule that is due during its own manual run is skipped once", async () => {
		const { schedules, add, release, forward } = slowSchedules();
		const slow = add("slow", 600);
		const manual = schedules.trigger(slow.id);
		const at = forward(601_000);
		await schedules.tick(at);
		await schedules.tick(forward(5000));
		expect(schedules.runs(slow.id).map((r) => r.status)).toEqual(["skipped"]);
		expect(schedules.get(slow.id)?.nextRunAt).toBe(at + 600_000);
		release();
		await manual;
	});

	test("a schedule update refuses an empty prompt like a create does", () => {
		const { schedules, add } = slowSchedules();
		const s = add("quick", 60);
		expect(() => schedules.update(s.id, { prompt: "  " })).toThrow(
			/prompt is required/,
		);
		expect(schedules.get(s.id)?.prompt).toBe("Ping");
		expect(
			schedules.update(s.id, { prompt: "", target: "workflow:check" }).prompt,
		).toBe("Execute workflow:check");
	});

	test("the scheduler reclaims expired lane leases while a schedule still runs", async () => {
		const rig = createServiceRig({ service: { schedulerIntervalMs: 20 } });
		cleanups.push(rig.close);
		const { service, store } = rig;
		service.schedules.tick = () => new Promise(() => {});
		service.lanes.create({
			slug: "lease",
			title: "Lease",
			tasks: [{ id: "t1", title: "T1" }],
		});
		service.lanes.claim("lease", { id: "operator", name: "op" });
		service.start();
		store.run("UPDATE lane_tasks SET lease_until=1 WHERE id='t1'");
		await until(() => store.getLaneTask("t1")?.status === "pending");
	});

	test("a lane schedule or an empty claim that reclaims a lease wakes the lane's waiters", async () => {
		const rig = createServiceRig();
		cleanups.push(rig.close);
		const { service, store } = rig;
		const events: string[] = [];
		service.events.on("lane", (ev) => events.push(`${ev.slug}:${ev.action}`));
		service.lanes.create({
			slug: "lease",
			title: "Lease",
			tasks: [{ id: "t1", title: "T1", maxAttempts: 1 }],
		});
		const expire = () => {
			service.lanes.claim("lease", { id: "operator", name: "op" });
			store.run("UPDATE lane_tasks SET lease_until=1 WHERE id='t1'");
			events.length = 0;
		};
		expire();
		const s = service.schedules.create({
			name: "sweep",
			kind: "heartbeat",
			intervalSec: 60,
			target: "lane:lease",
			prompt: "",
		});
		await service.schedules.trigger(s.id);
		expect(store.getLaneTask("t1")?.status).toBe("failed");
		expect(events).toEqual(["lease:updated"]);

		service.lanes.reopen("t1");
		expire();
		expect(
			service.lanes.claim("lease", { id: "operator", name: "op" }),
		).toBeNull();
		expect(events).toEqual(["lease:updated"]);
	});

	test("a daemon stop ends a running workflow and records it as an error", () =>
		withTempDir("pulsar-wf-", (home) =>
			withEnv({ PULSAR_HOME: home }, async () => {
				const store = new Store(":memory:");
				cleanups.push(() => store.close());
				const rig = createServiceRig({ store });
				cleanups.push(rig.close);
				const { workflows } = rig.service;
				await workflows.save("hang", "setInterval(() => {}, 1000);");
				const running = workflows.run("hang");
				await until(() => store.listWorkflowRuns("hang", 1).length === 1);
				rig.service.stop();
				expect(store.listWorkflowRuns("hang", 1)[0]).toMatchObject({
					status: "error",
					finishedAt: expect.any(Number),
					stderr: expect.stringContaining("Pulsar stopped"),
				});
				expect((await running).status).toBe("error");
				await expect(workflows.run("hang")).rejects.toThrow(/stopp/);
			}),
		));

	test("a start closes workflow and watcher runs that a crash left open", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		store.recordWorkflowRun({
			id: "wf_old",
			name: "old",
			args: {},
			status: "running",
			exitCode: null,
			stdout: "",
			stderr: "",
			startedAt: 1,
			finishedAt: null,
			triggeredBy: null,
		});
		const rig = createServiceRig({ store });
		cleanups.push(rig.close);
		const watcher = rig.service.watchers.create({
			name: "W",
			filter: { event: "room" },
			target: "agent:worker",
			prompt: "Look",
		});
		store.recordWatcherRun({
			id: "wrun_old",
			watcherId: watcher.id,
			threadKey: "t",
			eventKey: "e",
			attempts: 0,
			status: "ok",
			detail: null,
			startedAt: 1,
			finishedAt: null,
		});
		rig.service.start();
		expect(store.listWorkflowRuns("old", 1)[0]).toMatchObject({
			status: "error",
			finishedAt: expect.any(Number),
		});
		expect(store.listWatcherRuns(watcher.id)[0]).toMatchObject({
			status: "failed",
			finishedAt: expect.any(Number),
		});
	});

	test("workflow output keeps a character that arrives in two parts", () =>
		withTempDir("pulsar-wf-", (home) =>
			withEnv({ PULSAR_HOME: home }, async () => {
				const store = new Store(":memory:");
				cleanups.push(() => store.close());
				const wf = new WorkflowsService({ store });
				await wf.save(
					"euro",
					[
						'const b = Buffer.from("\u20ac");',
						"process.stdout.write(b.subarray(0, 1));",
						"setTimeout(() => process.stdout.write(b.subarray(1)), 200);",
					].join("\n"),
				);
				expect((await wf.run("euro")).stdout).toBe("\u20ac");
			}),
		));

	test.skipIf(process.platform === "win32")(
		"a workflow timeout settles the run and ends a subprocess that holds the pipes",
		async () => {
			const store = new Store(":memory:");
			cleanups.push(() => store.close());
			await withTempDir("pulsar-wf-", async (home) => {
				const prev = process.env.PULSAR_HOME;
				process.env.PULSAR_HOME = home;
				try {
					const wf = new WorkflowsService({ store });
					await wf.save(
						"hang",
						[
							'import { spawn } from "node:child_process";',
							'const child = spawn("sleep", ["9"], { stdio: "inherit" });',
							'console.log("PID=" + child.pid);',
							"setInterval(() => {}, 1000);",
						].join("\n"),
					);
					const started = Date.now();
					const run = await wf.run("hang", {}, { timeoutMs: 2000 });
					expect(run.status).toBe("timeout");
					expect(Date.now() - started).toBeLessThan(6000);
					expect(store.listWorkflowRuns("hang", 1)[0]?.status).toBe("timeout");
					const pid = Number(/PID=(\d+)/.exec(run.stdout)?.[1]);
					expect(pid).toBeGreaterThan(0);
					await until(() => {
						try {
							process.kill(pid, 0);
							return false;
						} catch {
							return true;
						}
					});
				} finally {
					if (prev === undefined) delete process.env.PULSAR_HOME;
					else process.env.PULSAR_HOME = prev;
				}
			});
		},
		15_000,
	);

	test("HTTP bearer gate & MCP lane/Wave-0/wait lifecycle", async () => {
		const rig = await createHttpRig({ prefix: "lanes-http" });
		cleanups.push(() => rig.close());
		expect(
			(await rig.json<{ features: string[] }>("/hello")).body.features,
		).toContain("lanes");
		const laneBody = {
			slug: "http-lane",
			title: "HTTP Lane",
			tasks: [{ id: "t1", title: "Do" }],
		};
		const schedBody = {
			name: "HTTP Sched",
			kind: "heartbeat",
			intervalSec: 60,
			target: "lane:http-lane",
			prompt: "tick",
		};
		expect((await rig.post("/lanes", laneBody)).status).toBe(401);
		expect((await rig.post("/schedules", schedBody)).status).toBe(401);
		await rig.startSession();
		expect((await rig.postAs("/lanes", laneBody)).status).toBe(200);
		expect((await rig.postAs("/schedules", schedBody)).status).toBe(200);

		await withMcp(async (spawn) => {
			const [coord, w1, w2] = await Promise.all([
				spawn("m6-c"),
				spawn("m6-1"),
				spawn("m6-2"),
			]);
			await Promise.all([
				call(coord, "set_identity", { name: "coord" }),
				call(w1, "set_identity", { name: "worker-1" }),
				call(w2, "set_identity", { name: "worker-2" }),
			]);

			const readyP = call(coord, "wait", {
				for: "lane:wait-demo:ready",
				timeout_seconds: 10,
			});
			await pause();
			expect(
				await call(coord, "lane", {
					action: "create",
					slug: "wait-demo",
					title: "Wait",
					tasks_json: JSON.stringify([{ id: "s1", title: "Step 1" }]),
				}),
			).toContain("lane:wait-demo");
			expect(await readyP).toContain("ready");
			const doneP = call(coord, "wait", {
				for: "lane:wait-demo:done",
				timeout_seconds: 10,
			});
			await pause();
			expect(
				await call(w1, "lane", { action: "claim", slug: "wait-demo" }),
			).toContain("s1");
			await call(w1, "lane", {
				action: "complete",
				task_id: "s1",
				result: "All green",
			});
			expect(await doneP).toContain("completed");

			await call(coord, "lane", {
				action: "create",
				slug: "wave0",
				title: "Wave 0",
				contract: "Contract: Foo v1",
			});
			const blocked = call(w1, "lane", {
				action: "claim",
				slug: "wave0",
				wait_seconds: 10,
			});
			await pause();
			await call(coord, "lane", {
				action: "add_tasks",
				slug: "wave0",
				tasks_json: JSON.stringify([{ id: "types", title: "Lock" }]),
			});
			expect(await blocked).toContain("Claimed types: Lock");
			const rescued = call(w2, "lane", {
				action: "claim",
				slug: "wave0",
				wait_seconds: 10,
			});
			await pause(50);
			await w1.close();
			expect(await rescued).toContain("Claimed types: Lock (attempt 2/3)");
			await call(w2, "lane", {
				action: "complete",
				task_id: "types",
				result: "Done",
				commit_sha: "abc1234",
				branch: "feat/w0",
			});
			expect(
				await call(w2, "lane", {
					action: "claim",
					slug: "wave0",
					wait_seconds: 10,
				}),
			).toContain("[lane_status=completed]");
		});
	}, 25_000);
});
