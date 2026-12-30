import { afterEach, describe, expect, test } from "bun:test";
import { formatWaitHint } from "../src/cli-format.ts";
import { CatchUp } from "../src/service/catch-up.ts";
import { InboxStateService } from "../src/service/inbox-state.ts";
import { Store } from "../src/store.ts";

describe("InboxStateService, CatchUp filtering, and cursor wait hints", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
	});

	test("follow, unfollow thread inside followed room with @mention override, snooze/unsnooze, and unreadFrom", () => {
		let now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const inbox = new InboxStateService({ store, now: () => now });

		inbox.follow("user:alice", "room:ops");
		expect(
			inbox.isFollowing("user:alice", "thread:t1", { roomKey: "room:ops" }),
		).toBe(true);

		// Unfollowing a thread silences it inside a followed room
		inbox.unfollow("user:alice", "thread:t1");
		expect(
			inbox.isFollowing("user:alice", "thread:t1", { roomKey: "room:ops" }),
		).toBe(false);
		// Direct @mention overrides unfollowed thread
		expect(
			inbox.isFollowing("user:alice", "thread:t1", {
				roomKey: "room:ops",
				mentioned: true,
			}),
		).toBe(true);
		// Sibling thread in followed room stays followed
		expect(
			inbox.isFollowing("user:alice", "thread:t2", { roomKey: "room:ops" }),
		).toBe(true);

		// Snooze expires automatically after untilMs
		inbox.snooze("user:alice", "thread:t2", now + 60_000);
		expect(inbox.isSnoozed("user:alice", "thread:t2")).toBe(true);
		expect(
			inbox.isFollowing("user:alice", "thread:t2", { roomKey: "room:ops" }),
		).toBe(false);
		now += 61_000;
		expect(inbox.isSnoozed("user:alice", "thread:t2")).toBe(false);
		expect(
			inbox.isFollowing("user:alice", "thread:t2", { roomKey: "room:ops" }),
		).toBe(true);

		// Explicit unsnooze
		inbox.snooze("user:alice", "thread:t2", now + 60_000);
		expect(inbox.unsnooze("user:alice", "thread:t2").snoozedUntil).toBeNull();
		expect(inbox.isSnoozed("user:alice", "thread:t2")).toBe(false);

		// unreadFrom persists cursor
		expect(
			inbox.setUnreadFrom("user:alice", "room:ops", "seq:42").unreadFrom,
		).toBe("seq:42");
		expect(inbox.list("user:alice")).toHaveLength(3);
	});

	test("CatchUp respects snooze/unfollow state and formatWaitHint formats continuation command", () => {
		const now = 1_700_000_000_000;
		const store = new Store(":memory:");
		cleanups.push(() => store.close());
		const inbox = new InboxStateService({ store, now: () => now });
		const catchUp = new CatchUp(store, () => now, inbox);

		const agentA = {
			id: "claude:1",
			name: "alpha",
			machine: "local",
			project: "pulsar",
			harness: "claude",
			sessionId: "s1",
			pid: null,
			cwd: "/tmp",
			branch: null,
			model: null,
			tags: [],
			status: "idle" as const,
			inbound: "accept" as const,
			reach: "push" as const,
			registered: true,
			activity: null,
			createdAt: now,
			lastSeen: now,
			meta: {},
		};
		const agentB = { ...agentA, id: "claude:2", name: "beta", sessionId: "s2" };
		catchUp.record(agentA, now, { text: "Finished A", resultAt: now });
		catchUp.record(agentB, now + 1, { text: "Finished B", resultAt: now + 1 });

		expect(catchUp.list("alice").map((x) => x.id)).toEqual([
			"claude:2",
			"claude:1",
		]);

		inbox.snooze("user:alice", "agent:claude:2", now + 60_000);
		expect(catchUp.list("alice").map((x) => x.id)).toEqual(["claude:1"]);

		inbox.unfollow("user:alice", "agent:claude:1");
		expect(catchUp.list("alice")).toEqual([]);

		expect(formatWaitHint("seq:12")).toBe("Next: pulsar --wait --after seq:12");
		expect(
			formatWaitHint(15, { command: "pulsar room get ops", target: "" }),
		).toBe("Next: pulsar room get ops --wait --after 15");
	});
});
