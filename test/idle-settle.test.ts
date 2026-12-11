import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Caller } from "../src/service/caller.ts";
import { createServiceRig } from "./http-harness.ts";

const T0 = Date.parse("2026-11-18T05:00:00Z");
const SETTLE = 4000;
const at = (ms: number) => setSystemTime(new Date(T0 + ms));

function withRig(
	settleMs: number,
	fn: (ctx: {
		svc: ReturnType<typeof createServiceRig>["service"];
		agent: ReturnType<ReturnType<typeof createServiceRig>["seedAgent"]>;
		updates: string[];
		row: () => { state: string; stateSince: number | null };
	}) => unknown,
) {
	const rig = createServiceRig({ machine: "t" });
	const svc = rig.service;
	svc.registry.idleSettleMs = settleMs;
	const agent = rig.seedAgent({
		harness: "omp",
		sessionId: null,
		pid: 4061,
		cwd: null,
		project: null,
		branch: null,
		registered: true,
	});
	const updates: string[] = [];
	svc.events.on("agent", (e) => {
		if (e.agent.id === agent.id) updates.push(e.agent.status);
	});
	return Promise.resolve(
		fn({
			svc,
			agent,
			updates,
			row: () => svc.app.views.row(svc.registry.get(agent.id) ?? agent),
		}),
	).finally(() => rig.close());
}

afterEach(() => setSystemTime());

describe("idle settle hold", () => {
	test("holds transient idles, settles real idles with timestamp & applies to live/busy/gone", async () => {
		await withRig(SETTLE, ({ svc, agent, updates, row }) => {
			at(0);
			svc.registry.setStatus(agent, "busy");
			at(10_000);
			svc.registry.setStatus(agent, "idle");
			expect(agent.status).toBe("busy");
			at(11_000);
			expect(row().state).toBe("busy");
			svc.registry.setStatus(agent, "busy");
			at(60_000);
			expect([row().state, row().stateSince, updates.includes("idle")]).toEqual(
				["busy", T0, false],
			);

			at(70_000);
			svc.registry.setStatus(agent, "idle");
			at(70_000 + SETTLE - 1);
			expect(row().state).toBe("busy");
			at(70_000 + SETTLE);
			expect([row().state, row().stateSince]).toEqual(["idle", T0 + 70_000]);

			at(80_000);
			svc.registry.setStatus(agent, "busy");
			expect([row().state, row().stateSince]).toEqual(["busy", T0 + 80_000]);
			svc.registry.setStatus(agent, "idle");
			svc.registry.markGone(agent);
			at(80_000 + SETTLE * 2);
			expect(row().state).toBe("offline");
		});

		await withRig(SETTLE, ({ svc, agent, row }) => {
			at(0);
			svc.registry.applyLiveStatus(agent, "busy", T0);
			at(3000);
			svc.registry.applyLiveStatus(agent, "idle", T0 + 2500);
			expect(row().state).toBe("busy");
			svc.registry.applyLiveStatus(agent, "busy", T0 + 3000);
			at(20_000);
			expect(row().state).toBe("busy");
			svc.registry.applyLiveStatus(agent, "idle", T0 + 10_000);
			expect([row().state, row().stateSince]).toEqual(["idle", T0 + 10_000]);
		});
	});

	test("settle timer announces idle and wakes idle waiters", () =>
		withRig(50, async ({ svc, agent, updates }) => {
			setSystemTime();
			svc.registry.setStatus(agent, "busy");
			const wentIdle = Date.now();
			svc.registry.setStatus(agent, "idle");
			let woke: unknown = null;
			const caller = {
				principal: { kind: "operator" },
				closed: new AbortController().signal,
				emit: () => {},
			} as unknown as Caller;
			void svc.waiters
				.add(caller, "watcher", "idle", agent.id, 5000)
				.then((r) => {
					woke = r;
				});
			await new Promise((r) => setTimeout(r, 10));
			expect(woke).toBeNull();
			await new Promise((r) => setTimeout(r, 80));
			expect([
				(woke as { event?: string })?.event,
				updates.includes("idle"),
				svc.registry.get(agent.id)?.status,
				svc.registry.statusSince(agent),
			]).toEqual(["idle", true, "idle", wentIdle]);
		}));
});
