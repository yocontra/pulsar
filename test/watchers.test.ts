import { afterEach, describe, expect, test } from "bun:test";
import { EventBus } from "../src/service/events.ts";
import { WatchersService } from "../src/service/watchers.ts";
import { Store } from "../src/store.ts";

describe("WatchersService", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
	});

	test("CRUD, filter matching (room/lane/status/labels/mention/source), and cooldown", async () => {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const bus = new EventBus();
		const seen: Array<{ watcher: string; event: string }> = [];
		const watchers = new WatchersService({
			store,
			events: bus,
			now: () => now,
			baseBackoffMs: 0,
			execute: async (w, ev) => {
				seen.push({ watcher: w.id, event: ev.eventKey });
				return { status: "ok", detail: "sent" };
			},
		});
		watchers.start();
		cleanups.push(() => watchers.stop());

		const wRoom = watchers.create({
			name: "Mention watcher",
			filter: {
				event: "room",
				room: "room:ops",
				mention: "@oncall",
				labels: { sev: "p1" },
				source: "github",
			},
			target: "agent:oncall",
			prompt: "Handle alert",
			cooldownSec: 60,
		});
		expect(watchers.list()).toHaveLength(1);
		expect(watchers.get(wRoom.id)?.name).toBe("Mention watcher");

		const wPaused = watchers.pause(wRoom.id);
		expect(wPaused.status).toBe("paused");
		bus.emit("room", {
			slug: "ops",
			action: "message",
			seq: 1,
			message: {
				id: "rm_1",
				roomSlug: "ops",
				seq: 1,
				fromId: "bot:gh",
				fromName: "gh",
				fromKind: "agent",
				body: "Paging @oncall",
				mentions: ["oncall"],
				replyTo: null,
				pinned: false,
				createdAt: now,
				labels: { sev: "p1" },
				provenance: { actor: "bot:gh", source: "github" },
			},
		});
		await watchers.drain();
		expect(seen).toHaveLength(0);

		watchers.resume(wRoom.id);
		// Non-matching label
		bus.emit("room", {
			slug: "ops",
			action: "message",
			seq: 2,
			message: {
				id: "rm_2",
				roomSlug: "ops",
				seq: 2,
				fromId: "bot:gh",
				fromName: "gh",
				fromKind: "agent",
				body: "Paging @oncall",
				mentions: ["oncall"],
				replyTo: null,
				pinned: false,
				createdAt: now,
				labels: { sev: "p3" },
				provenance: { actor: "bot:gh", source: "github" },
			},
		});
		// Matching event #1
		bus.emit("room", {
			slug: "ops",
			action: "message",
			seq: 3,
			message: {
				id: "rm_3",
				roomSlug: "ops",
				seq: 3,
				fromId: "bot:gh",
				fromName: "gh",
				fromKind: "agent",
				body: "Paging @oncall",
				mentions: ["oncall"],
				replyTo: null,
				pinned: false,
				createdAt: now,
				labels: { sev: "p1" },
				provenance: { actor: "bot:gh", source: "github" },
			},
		});
		// Within cooldown -> skipped
		now += 10_000;
		bus.emit("room", {
			slug: "ops",
			action: "message",
			seq: 4,
			message: {
				id: "rm_4",
				roomSlug: "ops",
				seq: 4,
				fromId: "bot:gh",
				fromName: "gh",
				fromKind: "agent",
				body: "Paging @oncall again",
				mentions: ["oncall"],
				replyTo: null,
				pinned: false,
				createdAt: now,
				labels: { sev: "p1" },
				provenance: { actor: "bot:gh", source: "github" },
			},
		});
		await watchers.drain();
		expect(seen).toHaveLength(1);
		const runs = watchers.runs(wRoom.id);
		expect(runs.some((r) => r.status === "skipped")).toBe(true);
		expect(runs.some((r) => r.status === "ok")).toBe(true);

		expect(watchers.update(wRoom.id, { name: "Renamed" }).name).toBe("Renamed");
		expect(watchers.delete(wRoom.id)).toBe(true);
		expect(watchers.get(wRoom.id)).toBeNull();
	});

	test("serializes per-thread execution, retries up to 5 times, isolates failures, and suppresses self-writes", async () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const bus = new EventBus();
		const order: string[] = [];
		const backoffs: number[] = [];
		let attemptsForFail = 0;

		const watchers = new WatchersService({
			store,
			events: bus,
			maxAttempts: 5,
			baseBackoffMs: 10,
			sleep: async (ms) => {
				backoffs.push(ms);
			},
			execute: async (_w, ev, ctx) => {
				const body =
					ev.event === "room"
						? ((ev.data as { message?: { body?: string } }).message?.body ?? "")
						: "";
				if (body === "fail") {
					attemptsForFail = ctx.attempt;
					order.push(`fail:${ctx.attempt}`);
					throw new Error("transient boom");
				}
				if (body === "self-write") {
					order.push("self-write");
					// Emitting synchronously inside execute must NOT re-trigger this watcher
					bus.emit("room", {
						slug: "dev",
						action: "message",
						seq: 99,
						message: {
							id: "rm_echo",
							roomSlug: "dev",
							seq: 99,
							fromId: "agent:bot",
							fromName: "bot",
							fromKind: "agent",
							body: "echo",
							mentions: [],
							replyTo: "root1",
							pinned: false,
							createdAt: Date.now(),
						},
					});
					return { status: "ok" };
				}
				order.push(`start:${body}`);
				await new Promise((r) => setTimeout(r, 15));
				order.push(`end:${body}`);
				return { status: "ok" };
			},
		});
		watchers.start();
		cleanups.push(() => watchers.stop());

		const w = watchers.create({
			name: "Thread watcher",
			filter: { event: "room", room: "dev" },
			target: "agent:bot",
			prompt: "Respond",
		});

		const emitMsg = (
			id: string,
			body: string,
			replyTo: string | null = "root1",
			provenance?: { actor: string; via?: string },
		) =>
			bus.emit("room", {
				slug: "dev",
				action: "message",
				seq: 1,
				message: {
					id,
					roomSlug: "dev",
					seq: 1,
					fromId: "agent:user",
					fromName: "user",
					fromKind: "agent",
					body,
					mentions: [],
					replyTo,
					pinned: false,
					createdAt: Date.now(),
					provenance,
				},
			});

		// Same thread: fail -> retries 5x -> isolated -> next event still runs
		emitMsg("m1", "fail");
		emitMsg("m2", "after-fail");
		emitMsg("m3", "self-write");
		// Provenance tagged with watcher id must also be ignored
		emitMsg("m4", "prov-echo", "root1", {
			actor: "agent:bot",
			via: `watcher:${w.id}`,
		});

		await watchers.drain();

		expect(attemptsForFail).toBe(5);
		expect(backoffs).toEqual([10, 20, 40, 80]);
		expect(order).toEqual([
			"fail:1",
			"fail:2",
			"fail:3",
			"fail:4",
			"fail:5",
			"start:after-fail",
			"end:after-fail",
			"self-write",
		]);
		const runs = watchers.runs(w.id);
		expect(runs.filter((r) => r.status === "failed")).toHaveLength(1);
		expect(runs.filter((r) => r.status === "ok")).toHaveLength(2);
	});

	test("a watcher that is paused between attempts does not run again", async () => {
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const bus = new EventBus();
		let runs = 0;
		const watchers: WatchersService = new WatchersService({
			store,
			events: bus,
			maxAttempts: 3,
			baseBackoffMs: 10,
			sleep: async () => {
				watchers.pause(w.id);
			},
			execute: async () => {
				runs++;
				throw new Error("offline");
			},
		});
		watchers.start();
		cleanups.push(() => watchers.stop());
		const w = watchers.create({
			name: "W",
			filter: { event: "agent:status" },
			target: "agent:worker",
			prompt: "Look",
		});
		watchers.dispatch("agent:status", {
			id: "a1",
			name: "a1",
			status: "idle",
		} as never);
		await watchers.drain();
		expect(runs).toBe(1);
		expect(store.listWatcherRuns(w.id)[0]).toMatchObject({
			status: "failed",
			attempts: 1,
			detail: "offline",
			finishedAt: expect.any(Number),
		});
	});
});
