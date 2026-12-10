/** Durable, at-least-once delivery (docs/delivery.md). */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import { join } from "node:path";
import { DaemonClient } from "../src/client.ts";
import { Daemon } from "../src/daemon.ts";
import { DRIVERS } from "../src/harnesses/index.ts";
import type { HarnessDriver, Scanned } from "../src/harnesses/types.ts";
import { socketPathFor } from "../src/paths.ts";
import {
	OFFLINE_HELD_DETAIL,
	OFFLINE_INBOX_DETAIL,
} from "../src/receipt-label.ts";
import { LIMITS } from "../src/service/limits.ts";
import type { DeliveredMessage, Message, Receipt } from "../src/types.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import {
	errorCodeOf,
	registration,
	rejectionOf,
	roundTrip,
	startDaemon,
	until,
} from "./helpers.ts";

setDefaultTimeout(15_000);

type SendRes = { message: Message; receipts: Receipt[] };
type WaitRes = { event: string; message?: DeliveredMessage; receipt?: Receipt };
type DoneRes = { ok: boolean; state: string; reply?: SendRes };
type S = Awaited<ReturnType<typeof session>>;
type Reg = Parameters<typeof registration>[0];
type To = string | { agent: { name: string } } | { name: string };
type Push = NonNullable<HarnessDriver["push"]>;

/** Short timers so redelivery happens within a test. */
const FAST = {
	tickMs: 25,
	ackTimeoutMs: 300,
	leaseMs: 400,
	backoffMs: 50,
	maxAttempts: 3,
	ttlMs: 60_000,
};

let daemon: Daemon;
let home: string;
let cleanup: () => void;
let fakePid = 910_000;
const clients: Array<{ close: () => void }> = [];
const drivers: HarnessDriver[] = [];

beforeEach(async () => {
	({ daemon, home, cleanup } = await startDaemon({ delivery: FAST }));
});
afterEach(async () => {
	for (const d of drivers.splice(0)) DRIVERS.splice(DRIVERS.indexOf(d), 1);
	for (const c of clients.splice(0)) c.close();
	await daemon.stop();
	cleanup();
});

const svc = () => daemon.service;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pushes = (s: S, id: string) =>
	s.pushes.filter((p) => p.message.id === id);
const gotPush = (s: S, id?: string, n = 1, ms?: number) =>
	until(() => (id ? pushes(s, id).length >= n : s.pushes.length >= n), ms);

async function session(id: string, pOrR: number | Reg = 0, acks = false) {
	const r = typeof pOrR === "number" ? { pid: pOrR } : pOrR;
	const pid = r.pid === 0 || r.pid === undefined ? fakePid++ : r.pid;
	const c = new DaemonClient();
	await c.connect(false);
	clients.push(c);
	// Listen before hello: a redelivery is pushed as soon as the session registers.
	const list: Array<{ message: DeliveredMessage; text: string }> = [];
	c.on("push", (d) => list.push(d as never));
	const cap = acks ? { capabilities: ["acks"] } : {};
	const reg = registration({ sessionId: id, ...cap, ...r, pid });
	const { agent } = await c.call<{ agent: { id: string; name: string } }>(
		"hello",
		{ protocol: PROTOCOL_VERSION, registration: reg },
	);
	return {
		client: c,
		agent,
		pushes: list,
		call: <T>(m: string, p = {}) => c.call<T>(m, p),
		kill: async () => {
			c.close();
			await until(() => !daemon.live().some((a) => a.id === agent.id));
		},
	};
}

const pi = (pid: number, resumeKey?: string) =>
	session("", { pid, sessionId: null, ...(resumeKey ? { resumeKey } : {}) });
const ref = (to: To) =>
	typeof to === "string"
		? to
		: `agent:${"agent" in to ? to.agent.name : to.name}`;
const send = (s: S, to: To, body: string, opt?: string | boolean | object) => {
	const ex =
		typeof opt === "string"
			? { priority: opt }
			: opt === true
				? { expectReply: true }
				: opt;
	return s.call<SendRes>("send", { to: ref(to), body, ...ex });
};
const reply = (s: S, id: string, body: string) =>
	s.call<SendRes>("reply", { messageId: id, body });
const ack = (s: S, id: string) => s.call("msg.ack", { messageId: id });
const done = (s: S, id: string, result?: string) =>
	s.call<DoneRes>("msg.done", { messageId: id, result });
const nack = (s: S, id: string, reason: string, retry?: boolean) =>
	s.call("msg.nack", { messageId: id, reason, retry });
const waitR = (s: S, id: string, t = 1) =>
	s.call<WaitRes>("wait", { for: `reply:${id}`, timeoutSeconds: t });
const inbox = (s: S, markRead?: boolean) =>
	s.call<{ messages: DeliveredMessage[] }>("inbox", { markRead });
const rcpt = async (s: S, id: string) =>
	(await s.call<{ receipts: Receipt[] }>("history", { messageId: id }))
		.receipts[0]!;
const dbState = (id: string, aid: string) =>
	svc()
		.store.receiptsFor(id)
		.find((x) => x.agentId === aid)?.state;
const queued = (id: string) => [
	{ agentId: id, state: "queued", detail: OFFLINE_INBOX_DETAIL },
];

async function ask(a: S, to: To, body: string, t = 10) {
	const sent = await send(a, to, body, {
		expectReply: true,
		priority: "urgent",
	});
	const waiting = waitR(a, sent.message.id, t);
	waiting.catch(() => {});
	await roundTrip(a.client);
	return { id: sent.message.id, sent, waiting };
}

async function pair(body: string, acks = false, pid = 0, t = 10) {
	const a = await session("s-a");
	const b = await session("s-b", pid, acks);
	const q = await ask(a, b, body, t);
	await gotPush(b);
	return { a, b, q };
}

async function pairAck(body: string, pid = 0) {
	const r = await pair(body, true, pid);
	await ack(r.b, r.q.id);
	return r;
}

async function noPush(s: S, id: string) {
	await roundTrip(s.client);
	await wait(FAST.backoffMs * 4);
	expect(pushes(s, id)).toHaveLength(0);
}

async function waits(
	a: S,
	q: { id: string; waiting: Promise<WaitRes> },
	w1: object,
	w2 = w1,
) {
	expect(await q.waiting).toMatchObject(w1);
	expect(await waitR(a, q.id)).toMatchObject(w2);
}

async function tickN(b: S, t: number, n: number, id?: string) {
	await svc().deliveries.tick(t);
	await roundTrip(b.client);
	expect(b.pushes).toHaveLength(n);
	if (id) expect(b.pushes[n - 1]!.message).toMatchObject({ id, attempt: 2 });
}

const row = (id: string, over: Partial<Scanned> = {}): Scanned => ({
	harness: id,
	sessionId: "c1",
	pid: process.pid,
	cwd: null,
	status: "idle",
	meta: {},
	...over,
});

async function drv(
	id: string,
	scan: () => Scanned[],
	opts: Partial<Push> & { sid?: string } = {},
) {
	const { sid = "c1", ...rest } = opts;
	const list: string[] = [];
	const s = { intervalMs: 60_000, sessions: scan };
	const push: Push = {
		canPush: () => true,
		deliver: async (_a, t) => {
			list.push(t);
			return { ok: true, via: "fixture" };
		},
		...rest,
	};
	const d: HarnessDriver = {
		id,
		label: id,
		matchProcess: () => false,
		scan: s,
		push,
	};
	DRIVERS.push(d);
	drivers.push(d);
	const rescan = () => svc().registry.runScan(id, s);
	await rescan();
	return { target: svc().registry.get(`${id}:${sid}`)!, rescan, list };
}

describe("redelivery after a session restart", () => {
	test("B's session dies after delivery, before ack: redelivered when it resumes; A's ask gets the reply", async () => {
		const { a, b, q } = await pair("which port?", false, 910_501);
		expect(b.pushes[0]!.message.attempt ?? 1).toBe(1);
		await b.kill();
		const wd = await rcpt(a, q.id);
		expect(wd.state).toBe("sent");
		expect(wd.detail).toMatch(/come back/);
		const b2 = await session("s-b", 910_502);
		await gotPush(b2, q.id);
		const again = pushes(b2, q.id)[0]!;
		expect(again.message.attempt).toBe(2);
		expect(again.text).toMatch(/retry 2\/3/);
		expect(again.text).toMatch(/check before you redo it/);
		await reply(b2, q.id, "8443");
		const ans = await q.waiting;
		expect(ans.event).toBe("reply");
		expect(ans.message!.body).toBe("8443");
		expect((await rcpt(a, q.id)).state).toBe("replied");
	});
	test("a reconnect of the same process is not a restart: no second push, attempt stays 1", async () => {
		const { a, b, q } = await pair("still 1?", false, 910_601);
		await b.kill();
		await noPush(await session("s-b", 910_601), q.id);
		expect((await rcpt(a, q.id)).attempt ?? 1).toBe(1);
	});
	test("an untracked message (no expectReply) is not redelivered after a restart", async () => {
		const a = await session("s-a");
		const b = await session("s-b", 910_701);
		const sent = await send(a, b, "fyi only");
		await gotPush(b);
		await b.kill();
		await noPush(await session("s-b", 910_702), sent.message.id);
	});
	async function grp(project: string, acks = false) {
		const a = await session("s-a");
		const b = await session("s-b", { project }, acks);
		const c = await session("s-c", { project }, acks);
		const { message } = await send(
			a,
			`select:project=${project}`,
			"anyone?",
			true,
		);
		await until(() => b.pushes.length === 1 && c.pushes.length === 1);
		return { a, b, c, id: message.id };
	}
	test("a group ask is not tracked: non-answerers are not redelivered or dead-lettered", async () => {
		const { a, b, c, id } = await grp("grp");
		await reply(b, id, "me");
		await c.kill();
		await session("s-c", { project: "grp" });
		await wait(FAST.ackTimeoutMs * 2);
		const h = await a.call<{ receipts: Receipt[] }>("history", {
			messageId: id,
		});
		expect(h.receipts.map((r) => r.state).sort()).not.toContain("dead");
	});
	test("a group ask acked by one recipient gets no lease: no redelivery after another answers", async () => {
		const { b, c, id } = await grp("grp2", true);
		await ack(b, id);
		await reply(c, id, "me");
		await wait(FAST.leaseMs * 3);
		expect(pushes(b, id)).toHaveLength(1);
	});
});

describe("sessions without a pid", () => {
	test("re-hellos of the same process are not restarts", async () => {
		const over = { pid: null, meta: { gen: "proc-1" } };
		const a = await session("s-a");
		const b = await session("s-np", over);
		const q = await ask(a, b, "one?");
		await gotPush(b);
		for (let i = 0; i < 3; i++)
			await (i === 0 ? b : await session("s-np", over)).kill();
		await noPush(await session("s-np", over), q.id);
		const r = await rcpt(a, q.id);
		expect(r.attempt ?? 1).toBe(1);
		expect(r.detail ?? "").not.toMatch(/come back/);
	});
	test("a new client process (another nonce) is a restart", async () => {
		const a = await session("s-a");
		const b = await session("s-np2", { pid: null, meta: { gen: "p1" } });
		const q = await ask(a, b, "two?");
		await gotPush(b);
		await b.kill();
		const b2 = await session("s-np2", { pid: null, meta: { gen: "p2" } });
		await gotPush(b2, q.id);
		expect(b2.pushes[0]!.message.attempt).toBe(2);
	});
});

describe("a scanned session pushed through its harness driver", () => {
	test("idle release picks up a replacement scan row and an edit during handoff", async () => {
		const opened = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const pushed: string[] = [];
		let status: Scanned["status"] = "busy";
		const deliver: Push["deliver"] = async (_a, text) => {
			pushed.push(text);
			if (pushed.length === 1) {
				opened.resolve();
				await finish.promise;
			}
			return { ok: true, via: "fixture" };
		};
		const { target, rescan } = await drv(
			"turn-boundary",
			() => [row("turn-boundary", { status })],
			{ canSteer: () => true, deliver },
		);
		try {
			const a = await session("s-a");
			await send(a, target, "First staged prompt", "normal");
			const second = await send(a, target, "Original second prompt", "normal");
			target.status = "idle";
			const rel = svc().router.releaseNextTurn(target);
			await opened.promise;
			status = "idle";
			await rescan();
			expect(svc().registry.get(target.id)).not.toBe(target);
			daemon.store.setMessageBody(second.message.id, "Edited second prompt");
			finish.resolve();
			await rel;
			expect(pushed).toHaveLength(2);
			expect(pushed[1]).toContain("Edited second prompt");
			expect(pushed[1]).not.toContain("Original second prompt");
		} finally {
			finish.resolve();
		}
	});
	test.each(["accept", "hold", "refuse"] as const)(
		"native discovery wakes pending input exactly once under the %s policy",
		async (policy) => {
			let ready = false;
			const scan = () => [
				row("wake-discovery", {
					sessionId: "exact",
					meta: { ready: ready ? "yes" : "no" },
				}),
			];
			const { target, rescan, list } = await drv("wake-discovery", scan, {
				sid: "exact",
				canPush: (ag) => ag.meta.ready === "yes",
			});
			const sender = await session("wake-source");
			for (const p of ["fyi", "normal", "urgent"]) {
				expect(
					(await send(sender, target, `Wake test ${p}`, p)).receipts[0]?.state,
				).toBe("queued");
			}
			expect(list).toEqual([]);
			svc().registry.setIdentity(target, { inbound: policy });
			ready = true;
			await rescan();
			if (policy !== "accept") {
				expect(list).toEqual([]);
				svc().registry.setIdentity(svc().registry.get(target.id)!, {
					inbound: "accept",
				});
			}
			await until(() => list.length === 2);
			await rescan();
			expect(list).toHaveLength(2);
			expect(list[0]).toContain("Wake test normal");
			expect(list[1]).toContain("Wake test urgent");
		},
	);
	test("an uncertain native handoff ends delivery without replay", async () => {
		let attempts = 0;
		const deliver: Push["deliver"] = async () => {
			attempts++;
			return {
				ok: false,
				uncertain: true,
				via: "fixture",
				detail: "Reply lost.",
			};
		};
		const { target } = await drv(
			"uncertain-handoff",
			() => [row("uncertain-handoff", { status: "busy" })],
			{ deliver },
		);
		const a = await session("s-a");
		const q = await ask(a, target, "uncertain");
		expect(q.sent.receipts).toMatchObject([
			{ state: "unknown", detail: "Delivery unknown: Reply lost." },
		]);
		expect(await q.waiting).toMatchObject({ event: "unknown" });
		await svc().router.flushQueued(target);
		expect(attempts).toBe(1);
	});
	test("the session restarts under the same id: redelivered through the driver", async () => {
		let found: Scanned[] = [row("fakeh")];
		const { target, rescan, list } = await drv("fakeh", () => found, {
			canPush: (ag) => ag.harness === "fakeh",
		});
		const a = await session("s-a");
		const q = await ask(a, target, "scanned?");
		await until(() => list.some((t) => t.includes(q.id)));
		found = [];
		await wait(5);
		await rescan();
		expect(svc().registry.get("fakeh:c1")?.status).toBe("gone");
		found = [row("fakeh", { pid: process.ppid })];
		await rescan();
		await until(() =>
			list.some((t) => t.includes(q.id) && t.includes("retry 2/3")),
		);
		expect(list.filter((t) => t.includes(q.id))).toHaveLength(2);
	});
});

describe("pi/omp: a resumed session under a new pid", () => {
	test("tracked messages follow the resume key to the new agent", async () => {
		const a = await session("s-a");
		const b = await pi(911_001, "pi:3f2a");
		const q = await ask(a, b, "still on it?");
		await gotPush(b);
		await b.kill();
		const b2 = await pi(911_002, "pi:3f2a");
		expect(b2.agent.id).not.toBe(b.agent.id);
		await gotPush(b2, q.id);
		expect(b2.pushes[0]!.message.attempt).toBe(2);
		await reply(b2, q.id, "yes");
		expect((await q.waiting).message!.body).toBe("yes");
	});
	test("the extension can report the key after hello", async () => {
		const a = await session("s-a");
		const b = await pi(911_101);
		await b.call("resume_key", { key: "pi:9c1" });
		const q = await ask(a, b, "x?");
		await gotPush(b);
		await b.kill();
		await gotPush(await pi(911_102, "pi:9c1"), q.id);
	});
	test("queued messages follow a conversation when its former process stays live", async () => {
		const a = await session("s-a");
		const key = "pi:queued-conversation";
		const b = await pi(911_103, key);
		const { message } = await send(
			a,
			`agent:${b.agent.id}`,
			"FYI for the original conversation",
			"fyi",
		);
		await b.call("resume_key", { key: "pi:other-conversation" });
		expect(await inbox(b, false)).toMatchObject({ messages: [] });
		const resumed = await pi(911_104, key);
		expect(await inbox(resumed, false)).toMatchObject({
			messages: [expect.objectContaining({ id: message.id })],
		});
		expect(await inbox(b, false)).toMatchObject({ messages: [] });
	});
});

describe("ack, lease and done", () => {
	test("B acks, then goes quiet past the lease: redelivered with attempt 2", async () => {
		const { a, b, q } = await pairAck("migrate the table");
		expect((await rcpt(a, q.id)).state).toBe("acked");
		await gotPush(b, q.id, 2, FAST.leaseMs * 4);
		expect(b.pushes[1]!.message.attempt).toBe(2);
	});
	test("acking again renews the lease", async () => {
		svc().jobs.stop();
		const { a, b, q } = await pairAck("long job");
		const firstAck = (await rcpt(a, q.id)).updatedAt;
		const renewedAt = firstAck + FAST.leaseMs / 2;
		const clock = spyOn(Date, "now").mockReturnValue(renewedAt);
		try {
			await ack(b, q.id);
		} finally {
			clock.mockRestore();
		}
		await svc().deliveries.tick(firstAck + FAST.leaseMs);
		await tickN(b, renewedAt + FAST.leaseMs - 1, 1);
		await tickN(b, renewedAt + FAST.leaseMs, 2, q.id);
	});
	test("a redelivery whose sender has left is framed with the sender's name, never as the terminal", async () => {
		const { a, b, q } = await pairAck("deploy it", 910_811);
		await b.kill();
		await a.kill();
		svc().registry.delete(a.agent.id);
		const b2 = await session("s-b", 910_812, true);
		await gotPush(b2, q.id);
		const text = pushes(b2, q.id)[0]!.text;
		expect(text).toContain(`[pulsar] agent:${a.agent.name}`);
		expect(text).not.toContain("the terminal");
	});
	test("B acks then crashes before done: redelivered to the resumed session", async () => {
		const { b, q } = await pairAck("deploy it", 910_801);
		await b.kill();
		const b2 = await session("s-b", 910_802, true);
		await gotPush(b2, q.id);
		expect(b2.pushes[0]!.message.attempt).toBe(2);
	});
	test("not acked within the ack timeout: redelivered, but only to clients that can ack", async () => {
		const a = await session("s-a");
		const canAck = await session("s-b", 0, true);
		const legacy = await session("s-c");
		const q1 = await ask(a, canAck, "q1");
		const q2 = await ask(a, legacy, "q2");
		await gotPush(canAck, q1.id, 2, FAST.ackTimeoutMs * 4);
		expect(pushes(legacy, q2.id)).toHaveLength(1);
	});
	test("the ack timer does not run while the recipient is busy", async () => {
		svc().jobs.stop();
		const a = await session("s-a");
		const b = await session("s-b", 0, true);
		await b.call("set_status", { status: "busy" });
		const q = await ask(a, b, "when you can");
		const due = svc().store.pendingDelivery(q.id, b.agent.id)!.dueAt!;
		await svc().deliveries.tick(due);
		await tickN(b, due + FAST.ackTimeoutMs, 1);
		await b.call("set_status", { status: "idle" });
		const nextDue = due + 2 * FAST.ackTimeoutMs;
		await tickN(b, nextDue - 1, 1);
		await tickN(b, nextDue, 2, q.id);
	});
	test("done without a result settles pending and later waits, without sending another message", async () => {
		const a = await session("asker");
		const b = await session("worker");
		const q = await ask(a, b, "check the queue", 1);
		await done(b, q.id);
		await waits(a, q, { event: "done", receipt: { state: "done" } });
		expect(svc().store.repliesTo(q.id)).toEqual([]);
		expect(a.pushes).toHaveLength(0);
	});
	test("one completed broadcast recipient leaves the sender waiting for another recipient's reply", async () => {
		const a = await session("asker");
		const b = await session("first");
		const c = await session("second");
		const q = await ask(a, "select:*", "who has a result?");
		await done(b, q.id);
		await reply(c, q.id, "found it");
		await waits(a, q, { event: "reply", message: { body: "found it" } });
	});
	test("done with a result settles A's ask and is terminal", async () => {
		const { a, b, q } = await pairAck("run the suite");
		await done(b, q.id, "412 passed");
		const ans = await q.waiting;
		expect(ans.event).toBe("reply");
		expect(ans.message!.body).toContain("412 passed");
		expect((await rcpt(a, q.id)).state).toBe("done");
		await wait(FAST.leaseMs * 2);
		expect(pushes(b, q.id)).toHaveLength(1);
	});
	test("a completion cannot replace a different reply from the same recipient", async () => {
		const { a, b, q } = await pair("check the suite", true);
		await reply(b, q.id, "first result");
		expect(await q.waiting).toMatchObject({ event: "reply" });
		expect(await errorCodeOf(done(b, q.id, "second result"))).toBe("conflict");
		expect((await rcpt(a, q.id)).state).toBe("replied");
	});
	test("done with a result when the asker left queues the reply in its inbox until it returns", async () => {
		const { a, b, q } = await pairAck("run the suite");
		await a.kill();
		await until(() => svc().registry.get(a.agent.id)?.status === "gone");
		const res = await done(b, q.id, "412 passed");
		expect(res).toMatchObject({ ok: true, state: "done" });
		expect(res.reply).toMatchObject({
			message: { replyTo: q.id, body: "412 passed" },
			receipts: queued(a.agent.id),
		});
		expect(dbState(q.id, b.agent.id)).toBe("done");
		await wait(FAST.leaseMs * 2);
		expect(pushes(b, q.id)).toHaveLength(1);
		const a2 = await session("s-a");
		await until(() => a2.pushes.some((p) => p.message.body === "412 passed"));
	});
	test("done with a result is recorded even when sending the result fails", async () => {
		const { b, q } = await pairAck("run the suite");
		expect(
			await errorCodeOf(done(b, q.id, "x".repeat(LIMITS.maxBody + 1))),
		).toBe("too_large");
		expect(dbState(q.id, b.agent.id)).toBe("done");
		await wait(FAST.leaseMs * 2);
		expect(pushes(b, q.id)).toHaveLength(1);
	});
	test("reply to an offline agent evicted from registry queues in its inbox and delivers when it returns", async () => {
		const a = await session("s-evicted");
		const b = await session("s-replier");
		const q = await ask(a, b, "status?");
		await gotPush(b);
		await a.kill();
		svc().registry.delete(a.agent.id);
		expect((await reply(b, q.id, "ready for review")).receipts).toMatchObject(
			queued(a.agent.id),
		);
		const a2 = await session("s-evicted");
		await until(() =>
			a2.pushes.some((p) => p.message.body === "ready for review"),
		);
	});
	test("reply to an offline agent respects inbound hold, refuse, and inbox cap", async () => {
		const b = await session("s-responder");
		const full = `recipient inbox is full (${LIMITS.inboxCap} unread)`;
		const cases: [string, string | null, string, string, boolean?][] = [
			["s-holder", "hold", "held", OFFLINE_HELD_DETAIL],
			["s-refuser", "refuse", "refused", "recipient refuses messages"],
			["s-full", null, "refused", full, true],
		];
		for (const [id, inbound, state, detail, cap] of cases) {
			const s = await session(id);
			if (inbound) await s.call("set_identity", { inbound });
			const q = await ask(s, b, id);
			await gotPush(b, q.id);
			await s.kill();
			if (cap) {
				const base = {
					fromId: b.agent.id,
					fromName: b.agent.name,
					to: s.agent.id,
					body: "x",
					priority: "normal" as const,
					replyTo: null,
					expectReply: false,
				};
				for (let i = 0; i < LIMITS.inboxCap; i++) {
					const mid = `mf_${i}`;
					svc().store.addAddressedMessage(
						{ ...base, id: mid, threadId: mid, createdAt: i },
						[s.agent.id],
					);
					svc().store.setReceipt({
						messageId: mid,
						agentId: s.agent.id,
						agentName: s.agent.name,
						state: "queued",
						via: null,
						detail: null,
						updatedAt: i,
					});
				}
			}
			expect((await reply(b, q.id, `ans-${id}`)).receipts).toMatchObject([
				{ agentId: s.agent.id, state, detail },
			]);
		}
	});
});

describe("nack", () => {
	test("nack retry=true: redelivered after backoff with the next attempt", async () => {
		const { b, q } = await pair("later please", true);
		await nack(b, q.id, "busy", true);
		await gotPush(b, q.id, 2);
		expect(b.pushes[1]!.message.attempt).toBe(2);
	});
	test("nack without retry is terminal; A's ask resolves at once with the reason", async () => {
		const { a, b, q } = await pair("delete prod", true, 0, 30);
		const started = Date.now();
		await nack(b, q.id, "not allowed");
		const ans = await q.waiting;
		expect(Date.now() - started).toBeLessThan(5000);
		expect(ans.event).toBe("nacked");
		expect(ans.receipt!.result ?? ans.receipt!.detail).toContain("not allowed");
		const declined = await rcpt(a, q.id);
		expect(declined.state).toBe("nacked");
		for (const result of [undefined, "completed later"]) {
			expect(await errorCodeOf(done(b, q.id, result))).toBe("conflict");
			expect(await rcpt(a, q.id)).toEqual(declined);
		}
	});
});

describe("dead letters", () => {
	test("after maxAttempts: dead, A's ask resolves early, A gets a notice", async () => {
		const a = await session("s-a");
		const b = await session("s-b", 0, true);
		const q = await ask(a, b, "never answered", 8);
		await waits(
			a,
			q,
			{ event: "dead" },
			{ event: "dead", receipt: { state: "dead" } },
		);
		expect(pushes(b, q.id)).toHaveLength(FAST.maxAttempts);
		const r = await rcpt(a, q.id);
		expect(r.state).toBe("dead");
		expect(r.attempt).toBe(FAST.maxAttempts);
		expect(
			(await inbox(a)).messages.some(
				(m) => m.from.name === "pulsar" && m.body.includes(q.id),
			),
		).toBe(true);
	});
	test("a recipient that never comes back expires at the ttl", async () => {
		await daemon.stop();
		cleanup();
		({ daemon, home, cleanup } = await startDaemon({
			delivery: { ...FAST, ttlMs: 500 },
		}));
		const { a, b, q } = await pair("hello?", false, 0, 8);
		await b.kill();
		await waits(
			a,
			q,
			{ event: "dead" },
			{ event: "dead", receipt: { state: "expired" } },
		);
		expect((await rcpt(a, q.id)).state).toBe("expired");
	});
});

describe("idempotency", () => {
	test("a late extension ack does not move a replied receipt back", async () => {
		const { a, b, q } = await pair("x?");
		await reply(b, q.id, "y");
		await b.call("ack", { messageId: q.id, via: "extension" });
		expect((await rcpt(a, q.id)).state).toBe("replied");
	});
	test("done twice and an identical reply twice change nothing the second time", async () => {
		const { a, b, q } = await pair("answer once", true);
		const first = await reply(b, q.id, "42");
		const second = await reply(b, q.id, "42");
		expect(second.message.id).toBe(first.message.id);
		await done(b, q.id);
		await done(b, q.id);
		const thread = await a.call<{ messages: Message[] }>("history", {
			messageId: q.id,
		});
		expect(thread.messages.filter((m) => m.replyTo === q.id)).toHaveLength(1);
	});
	test("a recipient needs a new message before sending another answer", async () => {
		const { a, b, q } = await pair("status?");
		await reply(b, q.id, "running");
		await q.waiting;
		expect((await rejectionOf(reply(b, q.id, "finished"))).message).toContain(
			"already answered",
		);
		expect(a.pushes.some((p) => p.message.body === "finished")).toBe(false);
	});
});

describe("daemon restart mid-flight", () => {
	test("receipts, attempts and due times survive; a resumed session gets the redelivery", async () => {
		const { q } = await pair("survive the restart", false, 910_901, 30);
		for (const c of clients.splice(0)) c.close();
		await daemon.stop();
		daemon = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
			delivery: FAST,
		});
		expect(await daemon.start()).toBe(true);

		const a2 = await session("s-a");
		const before = await rcpt(a2, q.id);
		expect(before.state).toBe("sent");
		expect(before.attempt ?? 1).toBe(1);
		const waiting = waitR(a2, q.id, 10);
		waiting.catch(() => {});
		const b2 = await session("s-b", 910_902);
		await gotPush(b2, q.id);
		expect(b2.pushes[0]!.message.attempt).toBe(2);
		await reply(b2, q.id, "made it");
		expect((await waiting).message!.body).toBe("made it");
	});
});

describe("1.x compatibility", () => {
	test("the extension's ack/nack RPCs keep their meaning", async () => {
		const { a, b, q } = await pair("x");
		await b.call("ack", { messageId: q.id, via: "extension" });
		const r = await rcpt(a, q.id);
		expect(r.state).toBe("delivered");
		expect(r.attempt ?? 1).toBe(1);
		const plain = await send(a, b, "back to inbox");
		await b.call("nack", { messageId: plain.message.id, reason: "busy" });
		expect((await inbox(b)).messages.map((m) => m.body)).toContain(
			"back to inbox",
		);
	});
	test("a client without the acks capability is never re-pushed on a timer", async () => {
		const { b, q } = await pair("legacy");
		await wait(FAST.ackTimeoutMs + FAST.leaseMs + 200);
		expect(pushes(b, q.id)).toHaveLength(1);
	});
});
