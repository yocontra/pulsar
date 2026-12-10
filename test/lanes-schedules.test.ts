import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	SessionOptionsResponse,
	SessionVerifyResponse,
} from "../src/http/wire.ts";
import { nextCronRun, validateCronExpr } from "../src/service/cron.ts";
import { PulsarService } from "../src/service/index.ts";
import { LanesService } from "../src/service/lanes.ts";
import { SchedulesService } from "../src/service/schedules.ts";
import { WorkflowsService } from "../src/service/workflows.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { restoreEnv, startDaemon } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const OWNER = "me@example.com";
const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function textOf(result: unknown): string {
	const content = (
		result as { content: Array<{ type: string; text?: string }> }
	).content;
	return content.map((c) => c.text ?? "").join("\n");
}

describe("lanes, workflows, schedules, HTTP auth, and MCP tools", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const fn of cleanups.splice(0).reverse()) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("cron parser validates expressions and computes next runs", () => {
		expect(() => validateCronExpr("*/5 * * * *")).not.toThrow();
		expect(() => validateCronExpr("0 9 * * 1-5")).not.toThrow();
		expect(() => validateCronExpr("@hourly")).not.toThrow();
		expect(() => validateCronExpr("@every 30s")).not.toThrow();

		expect(() => validateCronExpr("65 * * * *")).toThrow();
		expect(() => validateCronExpr("* * *")).toThrow();
		expect(() => validateCronExpr("@every 1s")).toThrow();
		expect(() => validateCronExpr("nope")).toThrow();

		const base = new Date(2026, 2, 16, 10, 12, 30, 0).getTime(); // Mon Mar 16 2026 10:12:30 local
		const every5 = nextCronRun("*/5 * * * *", base);
		expect(new Date(every5).getMinutes()).toBe(15);
		expect(every5).toBeGreaterThan(base);

		const hourly = nextCronRun("@hourly", base);
		expect(new Date(hourly).getHours()).toBe(11);
		expect(new Date(hourly).getMinutes()).toBe(0);

		const every30s = nextCronRun("@every 30s", base);
		expect(every30s).toBe(base + 30_000);

		const weekdayBase = new Date(2026, 2, 20, 10, 0, 0, 0).getTime(); // Fri Mar 20 2026 10:00
		const nextWeekday = new Date(nextCronRun("0 9 * * 1-5", weekdayBase));
		expect(nextWeekday.getDay()).toBe(1); // Monday Mar 23
		expect(nextWeekday.getHours()).toBe(9);
		expect(nextWeekday.getMinutes()).toBe(0);
	});

	test("LanesService enforces DAG dependencies, atomic claims, leases, retries, and requeue/cancel", async () => {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store, now: () => now });

		// Cycle rejection
		expect(() =>
			lanes.create({
				slug: "bad-cycle",
				title: "Cycle",
				tasks: [
					{ id: "a", title: "A", deps: ["b"] },
					{ id: "b", title: "B", deps: ["a"] },
				],
			}),
		).toThrow(/cycle/i);

		// Unknown dependency rejection
		expect(() =>
			lanes.create({
				slug: "bad-dep",
				title: "Missing Dep",
				tasks: [{ id: "a", title: "A", deps: ["missing"] }],
			}),
		).toThrow(/unknown task/i);

		const created = lanes.create({
			slug: "auth-rollout",
			title: "Auth Rollout",
			tasks: [
				{ id: "schema", title: "Migrate schema", priority: 10, maxAttempts: 2 },
				{
					id: "api",
					title: "Wire auth API",
					deps: ["schema"],
					priority: 8,
					files: ["src/auth.ts"],
					maxAttempts: 2,
				},
				{
					id: "ui",
					title: "Add UI sheet",
					deps: ["api"],
					priority: 5,
					maxAttempts: 2,
				},
			],
		});
		expect(created.tasks).toHaveLength(3);

		// Concurrent claim race: only one caller claims root task "schema"
		const [c1, c2] = await Promise.all([
			Promise.resolve().then(() =>
				lanes.claim(
					"auth-rollout",
					{ id: "agent:a1", name: "worker-1" },
					{ leaseSec: 30 },
				),
			),
			Promise.resolve().then(() =>
				lanes.claim(
					"auth-rollout",
					{ id: "agent:a2", name: "worker-2" },
					{ leaseSec: 30 },
				),
			),
		]);
		const winners = [c1, c2].filter((t) => t !== null);
		expect(winners).toHaveLength(1);
		const first = winners[0]!;
		expect(first.id).toBe("schema");
		expect(first.status).toBe("claimed");

		// Heartbeat extends lease
		now += 20_000;
		const hb = lanes.heartbeat("schema", first.ownerId, 60);
		expect(hb.leaseUntil).toBe(now + 60_000);

		// Expire lease past limit -> reclaimExpired moves back to pending (attempt 1 < maxAttempts 2)
		now += 120_000;
		const reclaimed = lanes.reclaimExpired(now);
		expect(reclaimed.requeued).toEqual(["schema"]);
		expect(
			lanes.get("auth-rollout")!.tasks.find((t) => t.id === "schema")!.status,
		).toBe("pending");

		// Re-claim and complete -> unlocks "api"
		const secondClaim = lanes.claim("auth-rollout", {
			id: "agent:a2",
			name: "worker-2",
		});
		expect(secondClaim?.id).toBe("schema");
		const doneSchema = lanes.complete(
			"schema",
			"agent:a2",
			"Applied migration",
		);
		expect(doneSchema.status).toBe("done");
		expect(doneSchema.result).toBe("Applied migration");

		// Claim "api", fail once -> goes pending for retry; fail twice -> terminal "failed"
		const apiClaim1 = lanes.claim("auth-rollout", {
			id: "agent:a1",
			name: "worker-1",
		});
		expect(apiClaim1?.id).toBe("api");
		const failedOnce = lanes.fail("api", "agent:a1", "flaky test");
		expect(failedOnce.status).toBe("pending");

		const apiClaim2 = lanes.claim("auth-rollout", {
			id: "agent:a1",
			name: "worker-1",
		});
		expect(apiClaim2?.id).toBe("api");
		const failedTwice = lanes.fail("api", "agent:a1", "permanent failure");
		expect(failedTwice.status).toBe("failed");

		// Dependent "ui" still cannot be claimed while "api" is failed
		expect(
			lanes.claim("auth-rollout", { id: "agent:a1", name: "worker-1" }),
		).toBeNull();

		// Requeue "api" resets it so it can be claimed again
		const requeued = lanes.requeue("api");
		expect(requeued.status).toBe("pending");
		expect(requeued.attempts).toBe(0);

		// Cancel "ui"
		const cancelled = lanes.cancel("ui");
		expect(cancelled.status).toBe("cancelled");
	});

	test("WorkflowsService saves 0600 scripts, runs with PULSAR_WORKFLOW_ARGS, and rejects traversal", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-wf-"));
		dirs.push(home);
		const prevHome = process.env.PULSAR_HOME;
		process.env.PULSAR_HOME = home;
		cleanups.push(() => restoreEnv("PULSAR_HOME", prevHome));

		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const workflows = new WorkflowsService({ store });

		await expect(
			workflows.save("../evil", "console.log('bad')"),
		).rejects.toThrow(/Invalid workflow name/);
		await expect(workflows.run("../evil")).rejects.toThrow(
			/Invalid workflow name/,
		);

		const saved = await workflows.save(
			"release-check",
			[
				"// @description Verify env args",
				'const args = JSON.parse(process.env.PULSAR_WORKFLOW_ARGS ?? "{}");',
				'console.log("TARGET=" + String(args.target ?? "none"));',
			].join("\n"),
		);
		expect(saved.name).toBe("release-check");
		expect(saved.description).toBe("Verify env args");
		if (process.platform !== "win32") {
			const mode = statSync(saved.path).mode & 0o777;
			expect(mode).toBe(0o600);
		}

		const listed = await workflows.list();
		expect(listed.map((w) => w.name)).toContain("release-check");

		const run = await workflows.run(
			"release-check",
			{ target: "main" },
			{
				triggeredBy: "test",
			},
		);
		expect(run.status).toBe("ok");
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain("TARGET=main");

		const history = workflows.runs("release-check");
		expect(history).toHaveLength(1);
		expect(history[0]!.id).toBe(run.id);
	});

	test("SchedulesService handles cron/heartbeat creation, pause/resume, trigger, tick, and skipIfBusy", async () => {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const executed: string[] = [];
		const schedules = new SchedulesService({
			store,
			now: () => now,
			execute: async (s) => {
				executed.push(s.target);
				if (s.target.startsWith("agent:") && s.skipIfBusy) {
					return { status: "skipped", detail: "Agent is busy" };
				}
				return { status: "ok", detail: `Executed ${s.target}` };
			},
		});

		const sWf = schedules.create({
			name: "Workflow Cron",
			kind: "cron",
			expr: "@every 60s",
			target: "workflow:release-check",
			prompt: "Check release",
		});
		const sLane = schedules.create({
			name: "Lane Notice",
			kind: "heartbeat",
			intervalSec: 30,
			target: "lane:auth-rollout",
			prompt: "Check stalled tasks",
		});
		const sAgent = schedules.create({
			name: "Agent Heartbeat",
			kind: "heartbeat",
			intervalSec: 30,
			target: "agent:worker-1",
			prompt: "Ping worker",
			skipIfBusy: true,
		});

		expect(schedules.list()).toHaveLength(3);

		// Pause and resume
		const paused = schedules.pause(sLane.id);
		expect(paused.status).toBe("paused");
		expect(paused.nextRunAt).toBeNull();
		const resumed = schedules.resume(sLane.id);
		expect(resumed.status).toBe("active");
		expect(resumed.nextRunAt).toBe(now + 30_000);

		// Manual trigger runs workflow schedule
		const manualRun = await schedules.trigger(sWf.id);
		expect(manualRun.status).toBe("ok");
		expect(executed).toEqual(["workflow:release-check"]);

		// Advance clock past all due schedules and tick()
		now += 65_000;
		const tickRuns = await schedules.tick(now);
		expect(tickRuns).toHaveLength(3);
		expect(tickRuns.find((r) => r.scheduleId === sAgent.id)?.status).toBe(
			"skipped",
		);
		expect(tickRuns.find((r) => r.scheduleId === sLane.id)?.status).toBe("ok");
		expect(schedules.runs(sWf.id).length).toBeGreaterThanOrEqual(2);

		schedules.delete(sLane.id);
		expect(schedules.list().some((s) => s.id === sLane.id)).toBe(false);
	});

	test("HTTP bearer auth gates /lanes & /schedules and MCP tools drive lanes, schedules, and wait", async () => {
		// 1. HTTP 401 vs Bearer 200 verification
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		const transport = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "studio"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await transport.listen();
		cleanups.push(async () => {
			await transport.close();
			service.stop();
			store.close();
		});

		const base = `http://127.0.0.1:${transport.port}`;
		const req = (path: string, init: RequestInit = {}) =>
			fetch(`${base}/api/v1${path}`, {
				...init,
				headers: {
					"X-Pulsar": "1",
					Origin: base,
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...init.headers,
				},
			});

		const hello = (await (await req("/hello")).json()) as {
			features: string[];
		};
		expect(hello.features).toContain("lanes");

		// Unauthenticated POST mutations return 401
		const unauthLane = await req("/lanes", {
			method: "POST",
			body: JSON.stringify({ slug: "http-lane", title: "HTTP Lane" }),
		});
		expect(unauthLane.status).toBe(401);

		const unauthSched = await req("/schedules", {
			method: "POST",
			body: JSON.stringify({
				name: "HTTP Sched",
				kind: "heartbeat",
				intervalSec: 60,
				target: "lane:http-lane",
				prompt: "tick",
			}),
		});
		expect(unauthSched.status).toBe(401);

		// Authenticate via WebAuthn SoftAuthenticator -> bearer token -> 200
		const auth = new SoftAuthenticator({ origin: base, rpId: "localhost" });
		const regOpts = (await (
			await req("/passkeys/register/options", {
				method: "POST",
				body: JSON.stringify({ label: "TestKey" }),
			})
		).json()) as { options: unknown };
		expect(
			(
				await req("/passkeys/register/verify", {
					method: "POST",
					body: JSON.stringify({
						response: auth.register(regOpts.options as never),
					}),
				})
			).status,
		).toBe(200);
		const sessOpts = (await (
			await req("/session/options", {
				method: "POST",
				body: JSON.stringify({ device: "Test" }),
			})
		).json()) as SessionOptionsResponse;
		const sessVerify = (await (
			await req("/session/verify", {
				method: "POST",
				body: JSON.stringify({
					requestId: sessOpts.requestId,
					assertion: auth.assert(sessOpts.options as never),
				}),
			})
		).json()) as SessionVerifyResponse;

		const bearer = { Authorization: `Bearer ${sessVerify.token}` };
		const authLane = await req("/lanes", {
			method: "POST",
			headers: bearer,
			body: JSON.stringify({
				slug: "http-lane",
				title: "HTTP Lane",
				tasks: [{ id: "t1", title: "Do thing" }],
			}),
		});
		expect(authLane.status).toBe(200);

		const authSched = await req("/schedules", {
			method: "POST",
			headers: bearer,
			body: JSON.stringify({
				name: "HTTP Sched",
				kind: "heartbeat",
				intervalSec: 60,
				target: "lane:http-lane",
				prompt: "tick",
			}),
		});
		expect(authSched.status).toBe(200);

		// 2. Real daemon + two stdio MCP clients calling `lane`, `schedule`, and `wait for="lane:<slug>"`
		const { daemon, home, cleanup } = await startDaemon();
		const clients: Client[] = [];
		cleanups.push(async () => {
			for (const c of clients) await c.close().catch(() => {});
			await daemon.stop();
			cleanup();
		});

		const spawnMcp = async (sessionId: string) => {
			const clientTransport = new StdioClientTransport({
				command: "node",
				args: [CLI, "mcp"],
				cwd: tmpdir(),
				env: {
					...(process.env as Record<string, string>),
					PULSAR_HOME: home,
					PULSAR_HARNESS: "codex",
					PULSAR_SESSION_ID: sessionId,
				},
				stderr: "ignore",
			});
			const client = new Client({ name: "m6-test", version: "0.0.0" });
			await client.connect(clientTransport);
			clients.push(client);
			return client;
		};

		const c1 = await spawnMcp("m6-coord");
		const c2 = await spawnMcp("m6-worker");

		const laneCreate = await c1.callTool({
			name: "lane",
			arguments: {
				action: "create",
				slug: "mcp-lane",
				title: "MCP Lane",
				tasks_json: JSON.stringify([{ id: "step-1", title: "Run tests" }]),
			},
		});
		expect(textOf(laneCreate)).toContain("lane:mcp-lane");

		// Worker starts waiting for lane updates, coordinator claims/completes (or vice versa)
		const waitPromise = c1.callTool({
			name: "wait",
			arguments: { for: "lane:mcp-lane", timeout_seconds: 10 },
		});
		await new Promise((r) => setTimeout(r, 150));

		const claimed = await c2.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "mcp-lane" },
		});
		expect(textOf(claimed)).toContain("step-1");

		const waited = await waitPromise;
		expect(textOf(waited)).toContain("lane:mcp-lane");

		const completed = await c2.callTool({
			name: "lane",
			arguments: {
				action: "complete",
				task_id: "step-1",
				result: "All green",
			},
		});
		expect(textOf(completed)).toContain("Completed step-1");

		const schedCreate = await c1.callTool({
			name: "schedule",
			arguments: {
				action: "create",
				name: "MCP Pulse",
				kind: "heartbeat",
				interval_sec: 45,
				target: "lane:mcp-lane",
				prompt: "Summarize progress",
			},
		});
		const schedText = textOf(schedCreate);
		expect(schedText).toContain("schedule:sched_");
		const schedId = /schedule:(sched_[a-f0-9]+)/.exec(schedText)![1]!;

		const schedList = await c1.callTool({
			name: "schedule",
			arguments: { action: "list" },
		});
		expect(textOf(schedList)).toContain(schedId);

		const schedPause = await c1.callTool({
			name: "schedule",
			arguments: { action: "pause", id: schedId },
		});
		expect(textOf(schedPause)).toContain("paused");

		const schedDel = await c1.callTool({
			name: "schedule",
			arguments: { action: "delete", id: schedId },
		});
		expect(textOf(schedDel)).toContain("Deleted");

		// Round 2 swarm hill-climb features over MCP: single-call contract pinning,
		// rich claim context (pinnedContract + depResults), claim_next on complete, and file overlap warnings.
		const overlapCreate = await c1.callTool({
			name: "lane",
			arguments: {
				action: "create",
				slug: "rich-lane",
				title: "Rich Swarm Lane",
				goal: "Verify rich claim and overlap checks",
				contract: "Contract: LedgerStore exports createAccount and post.",
				tasks_json: JSON.stringify([
					{
						id: "base",
						title: "Base module",
						files: ["src/shared.ts"],
						priority: 10,
					},
					{
						id: "p1",
						title: "Parallel collision A",
						files: ["src/overlap.ts"],
						priority: 5,
					},
					{
						id: "p2",
						title: "Parallel collision B",
						files: ["src/overlap.ts"],
						priority: 4,
					},
					{
						id: "downstream",
						title: "Consume base",
						deps: ["base"],
						files: ["src/index.ts"],
						priority: 1,
					},
				]),
			},
		});
		const createText = textOf(overlapCreate);
		expect(createText).toContain("Warnings");
		expect(createText).toContain('Parallel tasks "p1" and "p2"');
		expect(createText).toContain("src/overlap.ts");

		// Rich single-call claim returns pinned contract & goal without room history call
		const firstClaim = await c2.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "rich-lane" },
		});
		const firstText = textOf(firstClaim);
		expect(firstText).toContain("Claimed base:");
		expect(firstText).toContain("Goal: Verify rich claim and overlap checks");
		expect(firstText).toContain(
			"Contract: LedgerStore exports createAccount and post.",
		);

		// Atomic complete + claim_next chains into next ready task
		const chained = await c2.callTool({
			name: "lane",
			arguments: {
				action: "complete",
				task_id: "base",
				result: "Exported BaseApi",
				claim_next: true,
			},
		});
		const chainedText = textOf(chained);
		expect(chainedText).toContain("Completed base:");
		expect(chainedText).toContain("Claimed p1:");

		// Finish p1 and p2 to unlock downstream and verify upstream depResults appear on claim
		await c2.callTool({
			name: "lane",
			arguments: { action: "complete", task_id: "p1", result: "ok" },
		});
		await c2.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "rich-lane" },
		});
		await c2.callTool({
			name: "lane",
			arguments: { action: "complete", task_id: "p2", result: "ok" },
		});
		const downClaim = await c2.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "rich-lane" },
		});
		const downText = textOf(downClaim);
		expect(downText).toContain("Claimed downstream:");
		expect(downText).toContain("Upstream results:");
		expect(downText).toContain("base (Base module): Exported BaseApi");
	}, 25_000);

	test("detectParallelFileOverlaps ignores sequential tasks with transitive deps", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store });

		const seq = lanes.create({
			slug: "seq-lane",
			title: "Sequential",
			tasks: [
				{ id: "w0", title: "Contract", files: ["src/types.ts"], priority: 10 },
				{
					id: "w1",
					title: "Extend",
					deps: ["w0"],
					files: ["src/types.ts"],
					priority: 5,
				},
			],
		});
		expect(seq.warnings).toBeUndefined();
	});

	test("Wave 0 blocking claim(wait_seconds), no empty-create placeholder, cancelled excluded, status alias, and disconnect auto-requeue", async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const clients: Client[] = [];
		cleanups.push(async () => {
			for (const c of clients) await c.close().catch(() => {});
			await daemon.stop();
			cleanup();
		});

		const spawnMcp = async (sessionId: string) => {
			const clientTransport = new StdioClientTransport({
				command: "node",
				args: [CLI, "mcp"],
				cwd: tmpdir(),
				env: {
					...(process.env as Record<string, string>),
					PULSAR_HOME: home,
					PULSAR_HARNESS: "codex",
					PULSAR_SESSION_ID: sessionId,
				},
				stderr: "ignore",
			});
			const client = new Client({ name: "wave0-test", version: "0.0.0" });
			await client.connect(clientTransport);
			clients.push(client);
			return client;
		};

		const coord = await spawnMcp("w0-coord");
		const worker1 = await spawnMcp("w0-worker1");
		const worker2 = await spawnMcp("w0-worker2");
		await coord.callTool({
			name: "set_identity",
			arguments: { name: "coord" },
		});
		await worker1.callTool({
			name: "set_identity",
			arguments: { name: "worker-1" },
		});
		await worker2.callTool({
			name: "set_identity",
			arguments: { name: "worker-2" },
		});

		// P1-4: create without tasks_json leaves an empty 0/0 lane (no placeholder row).
		const emptyCreate = await coord.callTool({
			name: "lane",
			arguments: {
				action: "create",
				slug: "wave0-lane",
				title: "Wave 0 Empty Start",
				contract: "Contract: Foo interface v1",
			},
		});
		const emptyText = textOf(emptyCreate);
		expect(emptyText).toContain("0/0 done");
		expect(emptyText).toContain("No tasks yet.");

		// P0-1: worker-1 blocks in claim(wait_seconds=10) before tasks are added.
		const blockedClaimPromise = worker1.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "wave0-lane", wait_seconds: 10 },
		});
		await new Promise((r) => setTimeout(r, 40));

		const added = await coord.callTool({
			name: "lane",
			arguments: {
				action: "add_tasks",
				slug: "wave0-lane",
				tasks_json: JSON.stringify([
					{ id: "types", title: "Lock shared types", priority: 10 },
					{
						id: "impl",
						title: "Implement core",
						deps: ["types"],
						priority: 5,
					},
					{ id: "drop", title: "Obsolete slice", priority: 1 },
				]),
			},
		});
		expect(textOf(added)).toContain("0/3 done");

		const firstClaim = await blockedClaimPromise;
		expect(textOf(firstClaim)).toContain("Claimed types: Lock shared types");
		expect(textOf(firstClaim)).toContain("Contract: Foo interface v1");

		// Cancel obsolete task and verify status alias excludes it from total denominator.
		await coord.callTool({
			name: "lane",
			arguments: { action: "cancel", task_id: "drop" },
		});
		const statusRes = await coord.callTool({
			name: "lane",
			arguments: { action: "status", slug: "wave0-lane" },
		});
		const statusText = textOf(statusRes);
		expect(statusText).toContain("0/2 done, 1 claimed, 1 pending, 1 cancelled");

		// P0-2: immediate claim while all ready work is leased returns structured diagnostics.
		const miss = await worker2.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "wave0-lane" },
		});
		const missText = textOf(miss);
		expect(missText).toContain("[lane_status=all_claimed]");
		expect(missText).toContain("Active claims:");
		expect(missText).toContain("types (Lock shared types): owner=worker-1");
		expect(missText).toContain("Blocked tasks:");
		expect(missText).toContain("impl (Implement core): waiting on [types]");

		// P0-3 + P0-1: worker-2 waits in blocking claim; closing worker-1 auto-requeues and wakes worker-2.
		const waitRequeuePromise = worker2.callTool({
			name: "lane",
			arguments: { action: "claim", slug: "wave0-lane", wait_seconds: 10 },
		});
		await new Promise((r) => setTimeout(r, 50));
		await worker1.close();

		const rescuedClaim = await waitRequeuePromise;
		const rescuedText = textOf(rescuedClaim);
		expect(rescuedText).toContain(
			"Claimed types: Lock shared types (attempt 2/3)",
		);

		// Complete with commit_sha + branch + long result + claim_next=true.
		const longSummary =
			"Exported shared Foo types and verified strict tsc compilation cleanly across downstream dependents without any errors.";
		const completedTypes = await worker2.callTool({
			name: "lane",
			arguments: {
				action: "complete",
				task_id: "types",
				result: longSummary,
				commit_sha: "abc1234def",
				branch: "feat/wave0",
				claim_next: true,
			},
		});
		const compText = textOf(completedTypes);
		expect(compText).toContain("Completed types:");
		expect(compText).toContain("Claimed impl:");
		expect(compText).toContain("[branch=feat/wave0 commit=abc1234def]");

		// Non-truncated result in status output (P1-6).
		const fullStatus = textOf(
			await coord.callTool({
				name: "lane",
				arguments: { action: "status", slug: "wave0-lane" },
			}),
		);
		expect(fullStatus).toContain(longSummary);
		expect(fullStatus).toContain("updated=");

		// Finish last task, then verify claim(wait_seconds=10) returns immediately with lane_status=completed.
		await worker2.callTool({
			name: "lane",
			arguments: { action: "complete", task_id: "impl", result: "Done!" },
		});
		const start = Date.now();
		const finishedClaim = textOf(
			await worker2.callTool({
				name: "lane",
				arguments: { action: "claim", slug: "wave0-lane", wait_seconds: 10 },
			}),
		);
		expect(Date.now() - start).toBeLessThan(3000);
		expect(finishedClaim).toContain("[lane_status=completed]");
		expect(finishedClaim).toContain("Lane completed:");
	}, 25_000);

	test("wait for=lane:<slug>:ready and lane:<slug>:done resolve on lifecycle transitions", async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const clients: Client[] = [];
		cleanups.push(async () => {
			for (const c of clients) await c.close().catch(() => {});
			await daemon.stop();
			cleanup();
		});

		const spawnMcp = async (sessionId: string) => {
			const clientTransport = new StdioClientTransport({
				command: "node",
				args: [CLI, "mcp"],
				cwd: tmpdir(),
				env: {
					...(process.env as Record<string, string>),
					PULSAR_HOME: home,
					PULSAR_HARNESS: "codex",
					PULSAR_SESSION_ID: sessionId,
				},
				stderr: "ignore",
			});
			const client = new Client({ name: "wait-lane-test", version: "0.0.0" });
			await client.connect(clientTransport);
			clients.push(client);
			return client;
		};

		const coord = await spawnMcp("wl-coord");
		const observer = await spawnMcp("wl-obs");

		const readyPromise = observer.callTool({
			name: "wait",
			arguments: { for: "lane:wait-demo:ready", timeout_seconds: 10 },
		});
		await new Promise((r) => setTimeout(r, 40));

		await coord.callTool({
			name: "lane",
			arguments: {
				action: "create",
				slug: "wait-demo",
				title: "Wait Demo",
				tasks_json: JSON.stringify([{ id: "step1", title: "Step 1" }]),
			},
		});
		const readyRes = textOf(await readyPromise);
		expect(readyRes).toContain("lane:wait-demo");
		expect(readyRes).toContain("ready");

		const donePromise = observer.callTool({
			name: "wait",
			arguments: { for: "lane:wait-demo:done", timeout_seconds: 10 },
		});
		await new Promise((r) => setTimeout(r, 40));
		await coord.callTool({
			name: "lane",
			arguments: { action: "complete", task_id: "step1", result: "all good" },
		});
		const doneRes = textOf(await donePromise);
		expect(doneRes).toContain("lane:wait-demo");
		expect(doneRes).toContain("completed");
	}, 25_000);
});
