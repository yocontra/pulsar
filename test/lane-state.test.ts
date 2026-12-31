import { afterAll, describe, expect, test } from "bun:test";
import type { LaneTaskStatus } from "../src/http/wire.ts";
import {
	type LaneTaskEvent,
	laneTransition,
} from "../src/service/lane-state.ts";
import { Store } from "../src/store.ts";

const STATUSES: LaneTaskStatus[] = [
	"pending",
	"claimed",
	"blocked",
	"done",
	"failed",
	"cancelled",
];
const no = null;

// One column for each status, in the order of STATUSES.
const TABLE: [LaneTaskEvent, (LaneTaskStatus | null)[]][] = [
	[{ type: "claim" }, ["claimed", no, no, no, no, no]],
	[{ type: "heartbeat" }, [no, "claimed", no, no, no, no]],
	[{ type: "complete" }, ["done", "done", no, no, no, no]],
	[
		{ type: "fail", attemptsLeft: true },
		["pending", "pending", no, no, no, no],
	],
	[{ type: "fail", attemptsLeft: false }, ["failed", "failed", no, no, no, no]],
	[{ type: "release" }, [no, "pending", no, no, no, no]],
	[{ type: "block" }, ["blocked", "blocked", no, no, no, no]],
	[{ type: "unblock" }, [no, no, "pending", no, no, no]],
	[{ type: "reopen" }, [no, no, no, no, "pending", no]],
	[
		{ type: "requeue" },
		["pending", "pending", "pending", "pending", "pending", "pending"],
	],
	[
		{ type: "cancel" },
		["cancelled", "cancelled", "cancelled", no, "cancelled", "cancelled"],
	],
	[{ type: "reclaim", attemptsLeft: true }, [no, "pending", no, no, no, no]],
	[{ type: "reclaim", attemptsLeft: false }, [no, "failed", no, no, no, no]],
];

/** Sends the event through the store method that owns it. */
function apply(store: Store, event: LaneTaskEvent) {
	const now = 2_000;
	switch (event.type) {
		case "claim":
			return store.claimNextLaneTask({
				laneSlug: "l",
				ownerId: "b",
				ownerName: "b",
				leaseMs: 1_000,
				now,
			});
		case "heartbeat":
			return store.heartbeatLaneTask("t", 9_000, now);
		case "complete":
			return store.completeLaneTask("t", "r", now);
		case "fail":
			return store.failLaneTask("t", "e", now);
		case "release":
			return store.releaseLaneTask("t", now);
		case "block":
			return store.blockLaneTask("t", { kind: "k", reason: "r", now });
		case "unblock":
			return store.unblockLaneTask("t", now);
		case "reopen":
			return store.reopenLaneTask("t", now);
		case "requeue":
			return store.requeueLaneTask("t", now);
		case "cancel":
			return store.cancelLaneTask("t", now);
		case "reclaim":
			return store.reclaimTasksForOwner("a", now)[0];
	}
}

describe("lane task", () => {
	const store = new Store(":memory:");
	afterAll(() => store.close());
	store.createLane({ slug: "l", title: "L", now: 1 } as Parameters<
		Store["createLane"]
	>[0]);
	store.addLaneTask({
		id: "t",
		laneSlug: "l",
		title: "T",
		description: null,
		priority: 0,
		deps: [],
		files: [],
		maxAttempts: 3,
		now: 1,
	});

	for (const [event, row] of TABLE)
		for (const [i, from] of STATUSES.entries()) {
			const to = row[i] ?? null;
			test(`${from} + ${JSON.stringify(event)} = ${to ?? "refused"}`, () => {
				expect(laneTransition(from, event)).toBe(to);

				store.run(
					"UPDATE lane_tasks SET status=?, attempts=?, owner_id='a', lease_until=8000 WHERE id='t'",
					from,
					"attemptsLeft" in event && !event.attemptsLeft ? 3 : 1,
				);
				expect(apply(store, event)?.status ?? null).toBe(to);
				expect(store.getLaneTask("t")?.status).toBe(to ?? from);
			});
		}
});
