import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { LocalFeed } from "../src/federation/local.ts";
import { cleanFedAgent, PoolState } from "../src/federation/state.ts";
import type { PoolView } from "../src/service/pool.ts";
import type { Agent } from "../src/types.ts";
import { createServiceRig } from "./http-harness.ts";

const T0 = Date.parse("2026-11-18T05:00:00Z");
const MIN = 60_000;
const mkLocal = (svc: ReturnType<typeof createServiceRig>["service"]) =>
	svc.registry.upsert({
		harness: "pi",
		sessionId: "s1",
		pid: null,
		cwd: null,
		project: null,
		branch: null,
		tags: [],
		meta: {},
		registered: true,
	});

afterEach(() => setSystemTime());

describe("stateSince & federation statusSince", () => {
	test("local busy/idle, unknown->idle, needs-you, and remote/offline link times", () => {
		const { service: svc, close } = createServiceRig({ machine: "t" });
		try {
			setSystemTime(new Date(T0));
			const a = mkLocal(svc);
			expect(a.status).toBe("unknown");
			setSystemTime(new Date(T0 + 5 * MIN));
			svc.registry.setStatus(a, "idle");
			expect(svc.app.views.row(a).stateSince).toBe(T0);

			svc.registry.setStatus(a, "busy");
			setSystemTime(new Date(T0 + 8 * MIN));
			svc.registry.setStatus(a, "idle");
			setSystemTime(new Date(T0 + 40 * MIN));
			expect(svc.app.views.row(a)).toMatchObject({
				state: "idle",
				stateSince: T0 + 8 * MIN,
			});
			svc.registry.setStatus(a, "idle");
			expect(svc.app.views.row(a).stateSince).toBe(T0 + 8 * MIN);

			setSystemTime(new Date(T0 + 50 * MIN));
			svc.registry.setNeedsYou(a.id, { reason: "approval", detail: null });
			setSystemTime(new Date(T0 + 55 * MIN));
			expect(svc.app.views.row(a)).toMatchObject({
				state: "needs-you",
				stateSince: T0 + 50 * MIN,
			});

			const remote: Agent = {
				...a,
				id: "mb/pi:s9",
				status: "busy",
				meta: { machineId: "mb", localId: "pi:s9" },
			};
			let link: "tailnet" | "asleep" = "tailnet";
			let sent: number | null = T0 + 7 * MIN;
			svc.registry.pool = {
				machineId: "ma",
				agents: () => [remote],
				version: () => 1,
				needsYou: () => null,
				wake: () => "wakes",
				hasTranscript: () => false,
				canStop: () => false,
				statusSince: () => sent,
				machine: () => ({
					machineId: "mb",
					name: "b",
					link,
					linkSince: T0 + 20 * MIN,
					agents: 1,
				}),
			} as unknown as PoolView;
			expect(svc.app.views.row(remote).stateSince).toBe(T0 + 7 * MIN);
			link = "asleep";
			expect(svc.app.views.row(remote)).toMatchObject({
				state: "offline",
				stateSince: T0 + 20 * MIN,
			});
			link = "tailnet";
			sent = null;
			expect(svc.app.views.row(remote).stateSince).toBe(T0 + 55 * MIN);
		} finally {
			close();
		}
	});

	test("federation cleans statusSince, times link changes, and publishes LocalFeed statusSince", () => {
		const rec = { id: "a", name: "a", harness: "pi", status: "busy" };
		expect(cleanFedAgent({ ...rec, statusSince: T0 })?.statusSince).toBe(T0);
		expect(
			cleanFedAgent({ ...rec, statusSince: "x" })?.statusSince,
		).toBeUndefined();
		expect(cleanFedAgent(rec)?.statusSince).toBeUndefined();

		setSystemTime(new Date(T0));
		const state = new PoolState();
		const peer = state.upsert(
			{
				nodeId: "n",
				name: "b",
				dnsName: "b.x.ts.net",
				userId: "u",
				login: "me",
				tags: [],
				online: true,
			},
			{
				fedProtocol: [1, 1],
				features: [],
				pulsarVersion: "x",
				machineId: "mb",
				name: "b",
			},
			1,
		);
		setSystemTime(new Date(T0 + 4 * MIN));
		state.setLink(peer, "tailnet");
		setSystemTime(new Date(T0 + 6 * MIN));
		state.setLink(peer, "tailnet");
		expect(state.machine(peer).linkSince).toBe(T0 + 4 * MIN);

		const { service: svc, close } = createServiceRig({ machine: "t" });
		try {
			setSystemTime(new Date(T0));
			const a = mkLocal(svc);
			setSystemTime(new Date(T0 + MIN));
			svc.registry.setStatus(a, "busy");
			const feed = new LocalFeed(svc);
			feed.tick();
			expect(
				feed.snapshot().agents.find((x) => x.id === a.id)?.statusSince,
			).toBe(T0 + MIN);
		} finally {
			close();
		}
	});
});
