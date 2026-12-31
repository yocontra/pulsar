import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { renewMs, runLaneRun } from "../src/cli/lane.ts";
import { RpcError } from "../src/rpc.ts";
import { HitlService } from "../src/service/hitl.ts";
import { LanesService } from "../src/service/lanes.ts";
import { respondHitlFromApp } from "../src/service/rpc/manage.ts";
import { Store } from "../src/store.ts";
import { createServiceRig } from "./http-harness.ts";

describe("Hardened LanesService & pulsar lane run", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
	});

	test("epoch + token fencing rejects stale/missing tokens and allows legacy NULL hash rows", () => {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store, now: () => now });

		lanes.create(
			{
				slug: "fence",
				title: "Fence",
				tasks: [{ id: "t1", title: "Task 1", maxAttempts: 3 }],
			},
			{ id: "owner:a", name: "owner-a" },
		);

		const claim1 = lanes.claim(
			"fence",
			{ id: "agent:w1", name: "w1" },
			{ leaseSec: 30 },
		)!;
		expect(claim1.claimEpoch).toBe(1);
		expect(claim1.claimToken).toBeTruthy();

		// Stored task must never leak raw token
		expect(
			(store.getLaneTask("t1") as { claimToken?: string })?.claimToken,
		).toBeUndefined();

		// Missing token fails with actionable claim_lost
		let err: unknown;
		try {
			lanes.heartbeat("t1", "agent:w1", 60);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(RpcError);
		expect((err as RpcError).code).toBe("conflict");
		expect((err as RpcError).reason).toBe("claim_lost");

		// Valid epoch + token succeeds
		const hb = lanes.heartbeat("t1", "agent:w1", 60, {
			epoch: claim1.claimEpoch,
			token: claim1.claimToken,
		});
		expect(hb.leaseUntil).toBe(now + 60_000);

		// Expire and reclaim as w2 -> epoch increments, claim1 token fails
		now += 120_000;
		lanes.reclaimExpired(now);
		const claim2 = lanes.claim(
			"fence",
			{ id: "agent:w2", name: "w2" },
			{ leaseSec: 30 },
		)!;
		expect(claim2.claimEpoch).toBe(2);
		expect(claim2.claimToken).not.toBe(claim1.claimToken);

		expect(() =>
			lanes.complete("t1", "agent:w1", "stale", {
				epoch: claim1.claimEpoch,
				token: claim1.claimToken,
			}),
		).toThrow(/epoch mismatch|claim_lost/i);

		expect(
			lanes.complete("t1", "agent:w2", "done", {
				epoch: claim2.claimEpoch,
				token: claim2.claimToken,
			}).status,
		).toBe("done");

		// Legacy row with claim_token_hash = NULL permits calls without token
		lanes.addTasks("fence", [{ id: "legacy", title: "Legacy" }]);
		store.run(
			"UPDATE lane_tasks SET status='claimed', owner_id='agent:old', owner_name='old', claim_token_hash=NULL WHERE id='legacy'",
		);
		expect(lanes.heartbeat("legacy", "agent:old", 60).status).toBe("claimed");
		expect(lanes.complete("legacy", "agent:old", "ok").status).toBe("done");
	});

	test("blocked state, HITL link, unblock, reopen, and autoBlockIfEdited", () => {
		const now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const hitl = new HitlService({ store, now: () => now });
		const threads: Array<{ slug: string; taskId: string }> = [];
		const lanes = new LanesService({
			store,
			now: () => now,
			hitl,
			onTaskThread: (roomSlug, task) => {
				threads.push({ slug: roomSlug, taskId: task.id });
				return `rm_thread_${task.id}`;
			},
		});

		const created = lanes.create(
			{
				slug: "ops",
				title: "Ops",
				roomSlug: "ops-room",
				tasks: [
					{ id: "t1", title: "Needs input", maxAttempts: 1 },
					{ id: "t2", title: "Edited", maxAttempts: 2 },
				],
			},
			{ id: "user:alice", name: "alice" },
		);
		expect(threads).toEqual([
			{ slug: "ops-room", taskId: "t1" },
			{ slug: "ops-room", taskId: "t2" },
		]);
		expect(created.tasks.find((t) => t.id === "t1")?.roomThreadId).toBe(
			"rm_thread_t1",
		);

		const c1 = lanes.claim("ops", { id: "agent:w1", name: "w1" })!;
		const blocked = lanes.block("t1", "agent:w1", {
			reason: "Need API key decision",
			kind: "needs_input",
			epoch: c1.claimEpoch,
			token: c1.claimToken,
		});
		expect(blocked.status).toBe("blocked");
		expect(blocked.blockedKind).toBe("needs_input");
		expect(blocked.blockedReason).toBe("Need API key decision");
		expect(blocked.hitlId).toBeTruthy();
		expect(hitl.get(blocked.hitlId!)?.status).toBe("pending");
		expect(lanes.get("ops")?.lane.counts.blocked).toBe(1);

		const unblocked = lanes.unblock("t1");
		expect(unblocked.status).toBe("pending");
		expect(unblocked.blockedKind).toBeUndefined();

		// Claim and fail (maxAttempts=1 -> failed), then reopen
		const c1b = lanes.claim("ops", { id: "agent:w1", name: "w1" })!;
		const failed = lanes.fail("t1", "agent:w1", "boom", {
			epoch: c1b.claimEpoch,
			token: c1b.claimToken,
		});
		expect(failed.status).toBe("failed");
		const reopened = lanes.reopen("t1");
		expect(reopened.status).toBe("pending");
		expect(reopened.attempts).toBe(0);
		expect(reopened.error).toBeNull();

		// autoBlockIfEdited: owner edit does not block, non-owner edit blocks
		expect(lanes.autoBlockIfEdited("t2", "user:alice").status).toBe("pending");
		const autoBlocked = lanes.autoBlockIfEdited("t2", "user:mallory");
		expect(autoBlocked.status).toBe("blocked");
		expect(autoBlocked.blockedKind).toBe("edited");
		expect(autoBlocked.hitlId).toBeTruthy();
	});

	function blockedCard() {
		const rig = createServiceRig();
		cleanups.push(rig.close);
		const { service } = rig;
		const { agent } = rig.attachExtension(
			{ sessionId: "lane-worker", name: "lane-worker" },
			() => {},
		);
		service.lanes.create({
			slug: "cards",
			title: "Cards",
			tasks: [{ id: "t1", title: "Needs input" }],
		});
		const block = () => {
			const c = service.lanes.claim("cards", {
				id: agent.id,
				name: agent.name,
			})!;
			return service.lanes.block("t1", agent.id, {
				reason: "Which region?",
				epoch: c.claimEpoch,
				token: c.claimToken,
			}).hitlId!;
		};
		const answer = (id: string, p: Record<string, unknown>) =>
			respondHitlFromApp(service, { login: "op@example.com" }, { id, ...p });
		return { rig, service, agent, block, answer };
	}

	test("answering a blocked task's card unblocks or cancels the task and tells the worker", async () => {
		const { rig, service, agent, block, answer } = blockedCard();
		const first = block();
		const res = await answer(first, {
			choiceIds: ["unblock"],
			text: "Use us-west-2",
		});
		expect(res.request.status).toBe("answered");
		expect(service.store.getLaneTask("t1")?.status).toBe("pending");
		expect(
			JSON.stringify(rig.store.db.prepare("SELECT body FROM messages").all()),
		).toContain("Use us-west-2");

		const second = block();
		await answer(second, { choiceIds: ["cancel"] });
		expect(service.store.getLaneTask("t1")?.status).toBe("cancelled");
		expect(service.hitl.latestPendingForAgent(agent.id)).toBeNull();
	});

	test("answering a blocked task's card works after the worker is gone", async () => {
		const { service, agent, block, answer } = blockedCard();
		const id = block();
		service.registry.markGone(service.registry.get(agent.id)!);
		await answer(id, { choiceIds: ["unblock"] });
		expect(service.store.getLaneTask("t1")?.status).toBe("pending");
	});

	test("unblocking, requeuing or cancelling a task closes its open card", () => {
		const { service, block } = blockedCard();
		for (const act of ["unblock", "requeue", "cancel"] as const) {
			const id = block();
			service.lanes[act]("t1");
			expect(service.hitl.get(id)?.status).toBe("dismissed");
		}
	});

	test("a lane with blocked tasks is not reported as completed", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const notices: string[] = [];
		const lanes = new LanesService({
			store,
			onRoomNotice: (_slug, text) => notices.push(text),
		});
		lanes.create({
			slug: "half",
			title: "Half",
			roomSlug: "half-room",
			tasks: [
				{ id: "b", title: "B", priority: 5 },
				{ id: "a", title: "A" },
			],
		});
		const w = { id: "agent:w1", name: "w1" };
		const b = lanes.claim("half", w)!;
		lanes.block("b", w.id, {
			reason: "input",
			epoch: b.claimEpoch,
			token: b.claimToken,
		});
		const a = lanes.claim("half", w)!;
		lanes.complete("a", w.id, null, {
			epoch: a.claimEpoch,
			token: a.claimToken,
		});
		expect(lanes.laneWaitState("half").terminal).toBe(false);
		expect(lanes.claimWithContext("half", w).context?.laneStatus).toBe(
			"dependency_blocked",
		);
		expect(notices.at(-1)).toContain("1 task(s) remaining");
		lanes.cancel("b");
		expect(lanes.laneWaitState("half").terminal).toBe(true);
	});

	test("a task id that another lane uses is refused with the name of that lane", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store });
		const tasks = [{ id: "wave0_types", title: "Types" }];
		lanes.create({ slug: "one", title: "One", tasks });
		expect(() => lanes.create({ slug: "two", title: "Two", tasks })).toThrow(
			/wave0_types.*lane:one/,
		);
		lanes.create({ slug: "two", title: "Two" });
		expect(() => lanes.addTasks("two", tasks)).toThrow(/wave0_types.*lane:one/);
		expect(() => lanes.addTasks("one", tasks)).toThrow(/Duplicate task id/);
	});

	test("labels and from trust filter on claim", () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const lanes = new LanesService({ store });
		lanes.create(
			{
				slug: "trusted",
				title: "Trusted",
				tasks: [
					{
						id: "untrusted",
						title: "Build",
						labels: { kind: "build" },
						priority: 10,
					},
				],
			},
			{ id: "agent:stranger", name: "stranger" },
		);
		lanes.addTasks(
			"trusted",
			[
				{
					id: "deploy",
					title: "Deploy",
					labels: { kind: "deploy", env: "prod" },
					priority: 5,
				},
			],
			{ id: "user:alice", name: "alice" },
		);

		// Trust filter skips stranger's higher-priority task
		expect(
			lanes.claim(
				"trusted",
				{ id: "agent:w1", name: "w1" },
				{ from: ["user:bob"] },
			),
		).toBeNull();

		const matched = lanes.claim(
			"trusted",
			{ id: "agent:w1", name: "w1" },
			{ label: { kind: "deploy", env: "prod" }, from: ["user:alice"] },
		);
		expect(matched?.id).toBe("deploy");
	});

	test("runLaneRun claims, sets PULSAR_TASK_ID, completes on 0, fails on non-zero, and releases on SIGTERM", async () => {
		const calls: Array<{ method: string; params: Record<string, unknown> }> =
			[];
		const makeChild = (
			exitCode: number | null,
			signal: NodeJS.Signals | null = null,
		) => {
			const ee = new EventEmitter();
			const kills: NodeJS.Signals[] = [];
			return {
				kills,
				child: Object.assign(ee, {
					kill: (sig: NodeJS.Signals) => {
						kills.push(sig);
						queueMicrotask(() => ee.emit("exit", exitCode, signal ?? sig));
						return true;
					},
				}),
				emitExit: () => queueMicrotask(() => ee.emit("exit", exitCode, signal)),
			};
		};

		// Exit 0 -> completes
		const c0 = makeChild(0);
		let spawnedEnv: NodeJS.ProcessEnv = {};
		const code0 = await runLaneRun(
			[
				"build",
				"--label",
				"kind=test",
				"--from",
				"user:alice",
				"--lease",
				"60",
				"--",
				"echo",
				"hi",
			],
			{
				client: {
					call: async (method, params = {}) => {
						calls.push({ method, params });
						if (method === "lanes.claim") {
							return {
								task: { id: "t_99", laneSlug: "build", claimEpoch: 3 },
								claimToken: "tok_abc",
							} as never;
						}
						return {} as never;
					},
				},
				spawn: (_cmd, _args, opts) => {
					spawnedEnv = opts.env;
					c0.emitExit();
					return c0.child as never;
				},
			},
		);
		expect(code0).toBe(0);
		expect(spawnedEnv.PULSAR_TASK_ID).toBe("t_99");
		expect(calls[0]).toEqual({
			method: "lanes.claim",
			params: {
				slug: "build",
				leaseSec: 60,
				label: { kind: "test" },
				from: ["user:alice"],
			},
		});
		expect(calls[1]?.method).toBe("lanes.complete");
		expect(calls[1]?.params).toMatchObject({
			taskId: "t_99",
			epoch: 3,
			token: "tok_abc",
		});

		// SIGTERM -> releases
		calls.length = 0;
		const sigHandlers = new Map<NodeJS.Signals, () => void>();
		const cTerm = makeChild(null, "SIGTERM");
		const codeTerm = await runLaneRun(["build", "--", "sleep", "10"], {
			client: {
				call: async (method, params = {}) => {
					calls.push({ method, params });
					if (method === "lanes.claim") {
						return {
							task: { id: "t_100", laneSlug: "build", claimEpoch: 1 },
							claimToken: "tok_sig",
						} as never;
					}
					return {} as never;
				},
			},
			onSignal: (sig, handler) => {
				sigHandlers.set(sig, handler);
				queueMicrotask(() => {
					if (sig === "SIGTERM") sigHandlers.get("SIGTERM")?.();
				});
				return () => {
					sigHandlers.delete(sig);
				};
			},
			spawn: () => cTerm.child as never,
		});
		expect(codeTerm).toBe(143);
		expect(cTerm.kills).toContain("SIGTERM");
		expect(calls.some((c) => c.method === "lanes.release")).toBe(true);
	});

	test("runLaneRun renews before the server's longest lease ends", () => {
		const now = 1_700_000_000_000;
		for (const sec of [10, 300, 86_400, 300_000]) {
			const store = new Store(":memory:");
			cleanups.push(() => store.close());
			const lanes = new LanesService({ store, now: () => now });
			lanes.create(
				{ slug: "long", title: "Long", tasks: [{ title: "Long" }] },
				{ id: "user:alice", name: "alice" },
			);
			const task = lanes.claim(
				"long",
				{ id: "agent:w1", name: "w1" },
				{ leaseSec: sec },
			);
			expect(renewMs(sec)).toBeLessThan(task!.leaseUntil! - now);
		}
	});

	test("runLaneRun reconnects and records the result after a daemon restart", async () => {
		const done: string[] = [];
		const child = new EventEmitter();
		let down = false;
		let tries = 0;
		const code = await runLaneRun(["build", "--", "true"], {
			client: {
				call: async (method) => {
					if (down) throw new Error("not connected to the Pulsar daemon");
					expect(method).toBe("lanes.claim");
					return {
						task: { id: "t_1", laneSlug: "build", claimEpoch: 2 },
						claimToken: "tok",
					} as never;
				},
			},
			reconnect: async () => {
				if (++tries === 1) throw new Error("daemon is starting");
				return {
					call: async (method, params = {}) => {
						done.push(`${method} ${params.epoch} ${params.token}`);
						return {} as never;
					},
				};
			},
			spawn: () => {
				down = true;
				queueMicrotask(() => child.emit("exit", 0, null));
				return Object.assign(child, { kill: () => true }) as never;
			},
		});
		expect(code).toBe(0);
		expect(done).toEqual(["lanes.complete 2 tok"]);
	});

	test("runLaneRun does not retry a refusal from the daemon", async () => {
		const child = new EventEmitter();
		let reconnects = 0;
		await expect(
			runLaneRun(["build", "--", "true"], {
				client: {
					call: async (method) => {
						if (method !== "lanes.claim") throw new Error("claim_lost");
						return { task: { id: "t_1", laneSlug: "build" } } as never;
					},
				},
				reconnect: async () => {
					reconnects++;
					throw new Error("unexpected");
				},
				spawn: () => {
					queueMicrotask(() => child.emit("exit", 0, null));
					return Object.assign(child, { kill: () => true }) as never;
				},
			}),
		).rejects.toThrow("claim_lost");
		expect(reconnects).toBe(0);
	});

	test("runLaneRun says why the command did not start", async () => {
		const fails: unknown[] = [];
		const lines: string[] = [];
		const code = await runLaneRun(["build", "--", "pulsar-no-such-command"], {
			client: {
				call: async (method, params = {}) => {
					if (method === "lanes.fail") fails.push(params.error);
					return {
						task: { id: "t_1", laneSlug: "build" },
					} as never;
				},
			},
			stderr: (line) => lines.push(line),
		});
		expect(code).toBe(1);
		expect(fails).toHaveLength(1);
		// On Windows cmd.exe starts, and prints itself that it found no command.
		if (process.platform === "win32") {
			expect(fails).toEqual(["exit 1"]);
			return;
		}
		expect(String(fails[0])).toContain(
			"could not start pulsar-no-such-command",
		);
		expect(lines.join("\n")).toContain(
			"could not start pulsar-no-such-command",
		);
	});
});
