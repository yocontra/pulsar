import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { PushPayload } from "../src/http/wire.ts";
import { defaultPolicy, type PushPolicy } from "../src/push/policy.ts";
import {
	OperatorPushQueue,
	type PushItem,
} from "../src/service/operator-push.ts";
import { Store } from "../src/store.ts";
import { withTempDir } from "./helpers.ts";

const MINUTE = 60_000;
const endpoint = "https://web.push.apple.com/operator";
const start = Date.parse("2026-07-01T00:00:00Z");
const cleanups = new Set<() => void>();

afterEach(() => {
	for (const close of cleanups) close();
});

function fixture(at = start, path = ":memory:") {
	const store = new Store(path);
	const state = {
		now: at,
		live: [] as PushItem[],
		attempts: [] as { at: number; payload: PushPayload }[],
		provider: async () => 1,
	};
	const queue = new OperatorPushQueue(
		store,
		() => state.now,
		() => state.live,
		async (to, payload) => {
			expect(to).toBe(endpoint);
			state.attempts.push({ at: state.now, payload });
			return state.provider();
		},
	);
	const close = () => {
		queue.stop();
		store.close();
		cleanups.delete(close);
	};
	cleanups.add(close);
	queue.start();
	return {
		state,
		queue,
		close,
		subscribe(policy: PushPolicy, zoneKnown = true) {
			store.run(
				"INSERT INTO push_subscriptions(endpoint,p256dh,auth,login,created_at,policy,zone_known) VALUES(?,?,?,?,?,?,?)",
				endpoint,
				"key",
				"auth",
				"operator",
				state.now,
				JSON.stringify(policy),
				Number(zoneKnown),
			);
		},
		setPolicy(policy: PushPolicy, zoneKnown = true) {
			store.run(
				"UPDATE push_subscriptions SET policy=?, zone_known=? WHERE endpoint=?",
				JSON.stringify(policy),
				Number(zoneKnown),
				endpoint,
			);
			queue.changed();
		},
		async tick(at: number) {
			state.now = at;
			await queue.tick();
		},
	};
}

function request(key: string): PushItem {
	return {
		key,
		category: "questions",
		agent: key,
		payload: { kind: "approval", id: key, interaction: true, badge: 1 },
	};
}
function finished(key: string): PushItem {
	return {
		key,
		category: "finished",
		agent: key,
		payload: { kind: "finished", ref: key },
	};
}

test("unanswered requests retain one collection deadline and send once across restarts", async () => {
	await withTempDir("operator-push-dedup-", async (dir) => {
		const path = join(dir, "pulsar.sqlite");
		const a = fixture(start, path);
		a.subscribe(defaultPolicy("UTC"));
		a.state.live = [request("a")];
		await a.tick(start);
		a.state.live.push(request("b"));
		await a.tick(start + MINUTE - 1);
		expect(a.state.attempts).toBeEmpty();
		a.close();
		const b = fixture(start + MINUTE, path);
		b.state.live = [request("a"), request("b")];
		await b.tick(start + MINUTE);
		expect(b.state.attempts.map((x) => x.payload)).toMatchObject([
			{ kind: "digest", badge: 2, url: "/#/needs" },
		]);
		b.close();
		const c = fixture(start + 2 * MINUTE, path);
		// A peer's snapshot may arrive after the queue has restarted.
		await c.tick(start + 2 * MINUTE);
		c.state.live = [request("a"), request("b")];
		await c.tick(start + 3 * MINUTE);
		await c.tick(start + 4 * MINUTE);
		expect(c.state.attempts).toBeEmpty();
		c.close();
	});
});

test("an interrupted provider call preserves routine activity and enforces the retry interval after restart", async () => {
	await withTempDir("operator-push-retry-", async (dir) => {
		const path = join(dir, "pulsar.sqlite");
		const a = fixture(start, path);
		const policy = defaultPolicy("UTC");
		policy.categories.finished = true;
		a.subscribe(policy);
		a.queue.activity(finished("turn-a"));
		// Stop during delivery, before the queue can record a provider result.
		a.state.provider = async () => {
			a.queue.stop();
			return 0;
		};
		await a.tick(start + MINUTE);
		expect(a.state.attempts).toHaveLength(1);
		a.close();
		const b = fixture(start + MINUTE, path);
		b.state.provider = async () => 0;
		await b.tick(start + 2 * MINUTE - 1);
		expect(b.state.attempts).toBeEmpty();
		await b.tick(start + 2 * MINUTE);
		expect(b.state.attempts).toHaveLength(1);
		b.state.provider = async () => 1;
		await b.tick(start + 3 * MINUTE - 1);
		expect(b.state.attempts).toHaveLength(1);
		await b.tick(start + 3 * MINUTE);
		await b.tick(start + 4 * MINUTE);
		expect(b.state.attempts.map((a) => a.payload)).toMatchObject([
			{ kind: "finished", ref: "turn-a" },
			{ kind: "finished", ref: "turn-a" },
		]);
		b.close();
	});
});

test("the local quiet boundary holds requests, drops quiet activity and sends only unresolved requests at 5 PM", async () => {
	const due = Date.parse("2026-07-02T00:00:00Z"); // 5 PM on July 1 in Phoenix
	const quietStart = due - 8 * 60 * MINUTE;
	const a = fixture(quietStart - 20000);
	const policy = defaultPolicy("America/Phoenix");
	policy.categories.finished = true;
	a.subscribe(policy);
	a.state.live = [request("answered"), request("waiting")];
	await a.tick(quietStart - 20000);
	await a.tick(quietStart);
	a.queue.activity(finished("quiet"));
	a.state.live = [request("waiting")];
	await a.tick(due - 1);
	expect(a.state.attempts).toBeEmpty();
	await a.tick(due);
	expect(a.state.attempts.map((a) => a.payload)).toMatchObject([
		{ kind: "approval", id: "waiting" },
	]);
	await a.tick(due + MINUTE);
	expect(a.state.attempts).toHaveLength(1);
});

test("changing the interval or disabling a category applies to the open batch", async () => {
	const a = fixture();
	const policy = defaultPolicy("UTC");
	policy.minutes = 5;
	policy.categories.finished = true;
	a.subscribe(policy);
	a.state.live = [request("question")];
	a.queue.activity(finished("turn"));
	await a.tick(start);
	await a.tick(start + MINUTE);
	expect(a.state.attempts).toBeEmpty();
	policy.minutes = 1;
	policy.categories.questions = false;
	a.setPolicy(policy);
	await a.tick(start + MINUTE);
	expect(a.state.attempts.map((a) => a.payload)).toMatchObject([
		{ kind: "finished", ref: "turn" },
	]);
	await a.tick(start + 2 * MINUTE);
	expect(a.state.attempts).toHaveLength(1);
});

test("unknown device zone holds quiet-enabled delivery until the zone is supplied; quiet hours can be disabled", async () => {
	const noon = Date.parse("2026-07-01T19:00:00Z"); // noon in Phoenix
	const a = fixture(noon);
	const policy = defaultPolicy("UTC");
	a.subscribe(policy, false);
	a.state.live = [request("question")];
	await a.tick(noon);
	await a.tick(noon + MINUTE);
	expect(a.state.attempts).toBeEmpty();
	policy.timeZone = "America/Phoenix";
	a.setPolicy(policy);
	await a.tick(noon + 2 * MINUTE);
	expect(a.state.attempts).toBeEmpty();
	policy.quiet = false;
	a.setPolicy(policy);
	await a.tick(noon + 3 * MINUTE);
	expect(a.state.attempts.map((a) => a.payload)).toMatchObject([
		{ id: "question" },
	]);
});

test("an overnight quiet schedule survives the repeated hour and releases at the named local time", async () => {
	const during = Date.parse("2026-11-01T05:25:00Z"); // first 1:25 AM in New York
	const end = Date.parse("2026-11-01T07:30:00Z"); // 2:30 AM standard time
	const a = fixture(during);
	a.subscribe({
		...defaultPolicy("America/New_York"),
		start: "22:00",
		end: "02:30",
	});
	a.state.live = [request("fall-back")];
	await a.tick(during);
	await a.tick(end - 1);
	expect(a.state.attempts).toBeEmpty();
	await a.tick(end);
	expect(a.state.attempts.map((a) => a.payload)).toMatchObject([
		{ id: "fall-back" },
	]);
});
