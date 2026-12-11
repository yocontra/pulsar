import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Caller } from "../src/service/caller.ts";
import type { ServiceEvents } from "../src/service/events.ts";
import type { AgentStatus } from "../src/types.ts";
import { createServiceRig } from "./http-harness.ts";

const T0 = Date.parse("2026-11-18T05:00:00Z");
const at = (ms: number) => setSystemTime(new Date(T0 + ms));
afterEach(() => setSystemTime());

type Ev = ServiceEvents["agent:status"];
function withService(
	settleMs: number,
	fn: (ctx: {
		svc: ReturnType<typeof createServiceRig>["service"];
		events: Ev[];
		upsert: (
			s?: AgentStatus,
			sid?: string,
		) => ReturnType<ReturnType<typeof createServiceRig>["seedAgent"]>;
		moves: () => string[];
	}) => Promise<void> | void,
) {
	const rig = createServiceRig({ machine: "t" });
	const svc = rig.service;
	svc.registry.idleSettleMs = settleMs;
	const events: Ev[] = [];
	svc.events.on("agent:status", (e) => events.push(e));
	const upsert = (status?: AgentStatus, sessionId = "s1") =>
		rig.seedAgent({
			harness: "omp",
			sessionId,
			pid: 4061,
			cwd: null,
			project: null,
			branch: null,
			...(status ? { status } : {}),
		});
	return Promise.resolve(
		fn({
			svc,
			events,
			upsert,
			moves: () => events.map((e) => `${e.from}->${e.to}`),
		}),
	).finally(rig.close);
}

describe("agent:status transitions", () => {
	test("first sighting is silent, repeated statuses dedupe, idle settles with backdated timestamp & flaps suppress", async () => {
		await withService(0, ({ svc, events, upsert, moves }) => {
			at(0);
			const a = upsert("idle");
			expect(events).toEqual([]);
			at(1000);
			svc.registry.setStatus(a, "busy");
			svc.registry.setStatus(a, "busy");
			at(2000);
			svc.registry.setStatus(a, "idle");
			expect(moves()).toEqual(["idle->busy", "busy->idle"]);
			expect(events[0]).toEqual({
				agentId: a.id,
				from: "idle",
				to: "busy",
				at: T0 + 1000,
			});
		});

		await withService(4000, ({ svc, events, upsert, moves }) => {
			at(0);
			const a = upsert("idle");
			svc.registry.setStatus(a, "busy");
			at(10_000);
			svc.registry.setStatus(a, "idle");
			at(12_000);
			svc.registry.setStatus(a, "idle");
			expect(moves()).toEqual(["idle->busy"]);
			svc.registry.settleIdle(T0 + 14_000);
			expect(moves()).toEqual(["idle->busy", "busy->idle"]);
			expect(events[1]!.at).toBe(T0 + 10_000);
		});

		await withService(4000, ({ svc, upsert, moves }) => {
			at(0);
			const a = upsert("idle");
			svc.registry.setStatus(a, "busy");
			at(10_000);
			svc.registry.setStatus(a, "idle");
			at(11_000);
			svc.registry.setStatus(a, "busy");
			svc.registry.settleIdle(T0 + 60_000);
			expect(moves()).toEqual(["idle->busy"]);
		});
	});

	test("unknown<->idle is silent, scan & retire transitions emit busy/idle/gone & inherit tmux", async () => {
		await withService(0, ({ svc, events, upsert, moves }) => {
			at(0);
			const a = upsert("unknown");
			svc.registry.applyLiveStatus(a, "idle", T0);
			upsert("unknown");
			expect(events).toEqual([]);
			const again = svc.registry.get(a.id)!;
			svc.registry.applyLiveStatus(again, "busy", T0 + 500);
			svc.registry.setStatus(again, "unknown");
			expect(moves()).toEqual(["unknown->busy", "busy->unknown"]);
		});

		await withService(0, async ({ svc, upsert, moves }) => {
			at(0);
			upsert("idle");
			const a = upsert("busy");
			expect(moves()).toEqual(["idle->busy"]);
			const caller: Caller = {
				principal: { kind: "agent", agentId: a.id },
				closed: new AbortController().signal,
				emit: () => {},
			};
			svc.sessions.add(caller);
			const scan = (t: number) =>
				(
					svc.registry as unknown as {
						applyScan: (
							f: unknown[],
							h: Set<string>,
							s: number,
						) => Promise<void>;
					}
				).applyScan([], new Set(["omp"]), t);
			at(5000);
			await scan(T0 + 5000);
			expect(moves()).toEqual(["idle->busy", "busy->idle"]);
			svc.sessions.remove(caller);
			at(6000);
			await scan(T0 + 6000);
			expect(moves().at(-1)).toBe("idle->gone");
			upsert("idle");
			expect(moves().at(-1)).toBe("gone->idle");
		});

		await withService(0, ({ svc, events, upsert }) => {
			at(0);
			const old = upsert("idle", "old");
			const cur = upsert("idle", "new");
			old.meta.tmux = "%7";
			(
				svc.registry as unknown as {
					retireSession: (o: unknown, c: unknown) => void;
				}
			).retireSession(old, cur);
			expect(events.at(-1)).toMatchObject({
				agentId: old.id,
				from: "idle",
				to: "gone",
			});
			expect(svc.registry.get(cur.id)!.meta.tmux).toBe("%7");
			expect(svc.app.views.row(svc.registry.get(cur.id)!).tmux).toBe("%7");
			expect(svc.app.views.row(upsert("idle", "plain")).tmux).toBeUndefined();
		});
	});
});
