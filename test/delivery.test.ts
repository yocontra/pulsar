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
	const list: Array<{ message: DeliveredMessage; text: string }> = [];
	c.on("push", (d) => list.push(d as never));
	const reg = registration({
		sessionId: id,
		...(acks && { capabilities: ["acks"] }),
		...r,
		pid,
	});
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
const send = (s: S, to: To, body: string, opt?: string | boolean | object) =>
	s.call<SendRes>("send", {
		to: ref(to),
		body,
		...(typeof opt === "string"
			? { priority: opt }
			: opt === true
				? { expectReply: true }
				: opt),
	});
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
	const d: HarnessDriver = {
		id,
		label: id,
		matchProcess: () => false,
		scan: s,
		push: {
			canPush: () => true,
			deliver: async (_a, t) => {
				list.push(t);
				return { ok: true, via: "fixture" };
			},
			...rest,
		},
	};
	DRIVERS.push(d);
	drivers.push(d);
	const rescan = () => svc().registry.runScan(id, s);
	await rescan();
	return { target: svc().registry.get(`${id}:${sid}`)!, rescan, list };
}

describe("redelivery & session identity", () => {
	test("restart before ack redelivers; same-process reconnect or untracked does not", async () => {
		const { a, b, q } = await pair("which port?", false, 910_501);
		await b.kill();
		expect((await rcpt(a, q.id)).detail).toMatch(/come back/);
		const b2 = await session("s-b", 910_502);
		await gotPush(b2, q.id);
		expect(pushes(b2, q.id)[0]!.message.attempt).toBe(2);
		expect(pushes(b2, q.id)[0]!.text).toMatch(/retry 2\/3/);
		await reply(b2, q.id, "8443");
		expect(await q.waiting).toMatchObject({
			event: "reply",
			message: { body: "8443" },
		});
		expect((await rcpt(a, q.id)).state).toBe("replied");

		await a.kill();
		await b2.kill();
		const r2 = await pair("still 1?", false, 910_601);
		await r2.b.kill();
		const r2b = await session("s-b", 910_601);
		await noPush(r2b, r2.q.id);
		expect((await rcpt(r2.a, r2.q.id)).attempt ?? 1).toBe(1);
		await r2b.kill();
		await r2.a.kill();

		const a3 = await session("s-a3");
		const plain = await send(a3, await session("s-c", 910_701), "fyi only");
		const c1 = clients.at(-1)!;
		c1.close();
		await until(() => !daemon.live().some((x) => x.sessionId === "s-c"));
		await noPush(await session("s-c", 910_702), plain.message.id);
	});

	test("group asks are not redelivered or dead-lettered; pid-less nonce distinguishes restarts", async () => {
		const a = await session("s-a");
		const b = await session("s-b", { project: "grp" }, true);
		const c = await session("s-c", { project: "grp" }, true);
		const { message } = await send(a, "select:project=grp", "anyone?", true);
		await until(() => b.pushes.length === 1 && c.pushes.length === 1);
		await ack(b, message.id);
		await reply(c, message.id, "me");
		await wait(FAST.leaseMs * 2);
		expect(pushes(b, message.id)).toHaveLength(1);

		const np = await session("s-np", { pid: null, meta: { gen: "p1" } });
		const q = await ask(a, np, "one?");
		await gotPush(np);
		await np.kill();
		const np1 = await session("s-np", { pid: null, meta: { gen: "p1" } });
		await noPush(np1, q.id);
		await np1.kill();
		const np2 = await session("s-np", { pid: null, meta: { gen: "p2" } });
		await gotPush(np2, q.id);
		expect(np2.pushes[0]!.message.attempt).toBe(2);
	});
});

describe("scanned drivers & pi/omp resume keys", () => {
	test("idle release picks up replacement scan & edit; uncertain handoff stops replay; same-id restart redelivers", async () => {
		const opened = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const pushed: string[] = [];
		let status: Scanned["status"] = "busy";
		const { target, rescan } = await drv(
			"turn-boundary",
			() => [row("turn-boundary", { status })],
			{
				canSteer: () => true,
				deliver: async (_a, text) => {
					pushed.push(text);
					if (pushed.length === 1) {
						opened.resolve();
						await finish.promise;
					}
					return { ok: true, via: "fixture" };
				},
			},
		);
		const a = await session("s-a");
		await send(a, target, "First", "normal");
		const second = await send(a, target, "Original second", "normal");
		target.status = "idle";
		const rel = svc().router.releaseNextTurn(target);
		await opened.promise;
		status = "idle";
		await rescan();
		daemon.store.setMessageBody(second.message.id, "Edited second");
		finish.resolve();
		await rel;
		expect(pushed[1]).toContain("Edited second");

		let attempts = 0;
		const { target: unc } = await drv(
			"uncertain-handoff",
			() => [row("uncertain-handoff", { status: "busy" })],
			{
				deliver: async () => {
					attempts++;
					return { ok: false, uncertain: true, via: "fixture", detail: "Lost" };
				},
			},
		);
		const q = await ask(a, unc, "uncertain");
		expect(q.sent.receipts).toMatchObject([
			{ state: "unknown", detail: "Delivery unknown: Lost" },
		]);
		expect(await q.waiting).toMatchObject({ event: "unknown" });
		await svc().router.flushQueued(unc);
		expect(attempts).toBe(1);

		let found: Scanned[] = [row("fakeh")];
		const {
			target: fh,
			rescan: rescanF,
			list,
		} = await drv("fakeh", () => found, {
			canPush: (ag) => ag.harness === "fakeh",
		});
		const qf = await ask(a, fh, "scanned?");
		await until(() => list.some((t) => t.includes(qf.id)));
		found = [];
		await rescanF();
		expect(svc().registry.get("fakeh:c1")?.status).toBe("gone");
		found = [row("fakeh", { pid: process.ppid })];
		await rescanF();
		await until(() =>
			list.some((t) => t.includes(qf.id) && t.includes("retry 2/3")),
		);
	});

	test.each(["accept", "hold", "refuse"] as const)(
		"native discovery wakes pending input once under %s policy",
		async (policy) => {
			let ready = false;
			const { target, rescan, list } = await drv(
				"wake-discovery",
				() => [
					row("wake-discovery", {
						sessionId: "exact",
						meta: { ready: ready ? "yes" : "no" },
					}),
				],
				{ sid: "exact", canPush: (ag) => ag.meta.ready === "yes" },
			);
			const sender = await session("wake-source");
			for (const p of ["fyi", "normal", "urgent"])
				await send(sender, target, `Wake ${p}`, p);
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
		},
	);

	test("pi/omp resume keys track live & restarted conversations", async () => {
		const a = await session("s-a");
		const b = await pi(911_001, "pi:3f2a");
		const q = await ask(a, b, "still on it?");
		await gotPush(b);
		await b.kill();
		const b2 = await pi(911_002, "pi:3f2a");
		await gotPush(b2, q.id);
		await reply(b2, q.id, "yes");
		expect((await q.waiting).message!.body).toBe("yes");

		const live = await pi(911_103, "pi:conv-1");
		const { message } = await send(a, `agent:${live.agent.id}`, "FYI", "fyi");
		await live.call("resume_key", { key: "pi:conv-2" });
		expect((await inbox(live, false)).messages).toEqual([]);
		const resumed = await pi(911_104, "pi:conv-1");
		expect((await inbox(resumed, false)).messages.map((m) => m.id)).toEqual([
			message.id,
		]);
	});
});

describe("ack, lease, done, nack & dead letters", () => {
	test("ack timeout, lease expiry/renewal, busy pause & crash before done", async () => {
		const mig = await pairAck("migrate", 910_801);
		await mig.b.kill();
		await mig.a.kill();
		const b2 = await session("s-b", 910_802, true);
		await gotPush(b2, mig.q.id);
		expect(b2.pushes[0]!.message.attempt).toBe(2);
		await done(b2, mig.q.id);
		await b2.kill();

		const aAck = await session("s-ack");
		const canAck = await session("s-can-ack", 0, true);
		const qAck = await ask(aAck, canAck, "ack timeout");
		await gotPush(canAck, qAck.id, 2, FAST.ackTimeoutMs * 4);
		await aAck.kill();
		await canAck.kill();

		svc().jobs.stop();
		const r2 = await pairAck("long job");
		const firstAck = (await rcpt(r2.a, r2.q.id)).updatedAt;
		const renewedAt = firstAck + FAST.leaseMs / 2;
		const clock = spyOn(Date, "now").mockReturnValue(renewedAt);
		try {
			await ack(r2.b, r2.q.id);
		} finally {
			clock.mockRestore();
		}
		await svc().deliveries.tick(firstAck + FAST.leaseMs);
		await tickN(r2.b, renewedAt + FAST.leaseMs - 1, 1);
		await tickN(r2.b, renewedAt + FAST.leaseMs, 2, r2.q.id);

		const busyB = await session("s-busy", 0, true);
		await busyB.call("set_status", { status: "busy" });
		const qB = await ask(r2.a, busyB, "when free");
		const due = svc().store.pendingDelivery(qB.id, busyB.agent.id)!.dueAt!;
		await tickN(busyB, due + FAST.ackTimeoutMs, 1);
		await busyB.call("set_status", { status: "idle" });
		await tickN(busyB, due + 2 * FAST.ackTimeoutMs, 2, qB.id);
	});

	test("done, offline reply queuing/policies, nack & dead letters", async () => {
		const a = await session("asker");
		const b = await session("worker");
		const q1 = await ask(a, b, "check", 1);
		await done(b, q1.id);
		expect(await q1.waiting).toMatchObject({
			event: "done",
			receipt: { state: "done" },
		});

		const p = await pairAck("run suite");
		await p.a.kill();
		await until(() => svc().registry.get(p.a.agent.id)?.status === "gone");
		const res = await done(p.b, p.q.id, "412 passed");
		expect(res.reply).toMatchObject({
			message: { replyTo: p.q.id, body: "412 passed" },
			receipts: [
				{
					agentId: p.a.agent.id,
					state: "queued",
					detail: OFFLINE_INBOX_DETAIL,
				},
			],
		});
		expect(dbState(p.q.id, p.b.agent.id)).toBe("done");
		const aBack = await session("s-a");
		await until(() =>
			aBack.pushes.some((x) => x.message.body === "412 passed"),
		);

		expect(
			await errorCodeOf(done(p.b, p.q.id, "x".repeat(LIMITS.maxBody + 1))),
		).toBe("conflict");

		const qNack = await ask(a, b, "later?", 10);
		await gotPush(b, qNack.id);
		await nack(b, qNack.id, "busy", true);
		await gotPush(b, qNack.id, 2);
		await nack(b, qNack.id, "not allowed");
		expect(await qNack.waiting).toMatchObject({
			event: "nacked",
			receipt: { state: "nacked" },
		});
		expect(await errorCodeOf(done(b, qNack.id))).toBe("conflict");

		const full = `recipient inbox is full (${LIMITS.inboxCap} unread)`;
		for (const [id, inbound, state, detail, cap] of [
			["s-holder", "hold", "held", OFFLINE_HELD_DETAIL],
			["s-refuser", "refuse", "refused", "recipient refuses messages"],
			["s-full", null, "refused", full, true],
		] as const) {
			const s = await session(id);
			if (inbound) await s.call("set_identity", { inbound });
			const qs = await ask(s, b, id);
			await gotPush(b, qs.id);
			await s.kill();
			if (cap)
				for (let i = 0; i < LIMITS.inboxCap; i++) {
					const mid = `mf_${i}`;
					svc().store.addAddressedMessage(
						{
							id: mid,
							threadId: mid,
							fromId: b.agent.id,
							fromName: b.agent.name,
							to: s.agent.id,
							body: "x",
							priority: "normal",
							replyTo: null,
							expectReply: false,
							createdAt: i,
						},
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
			expect((await reply(b, qs.id, `ans-${id}`)).receipts).toMatchObject([
				{ agentId: s.agent.id, state, detail },
			]);
		}

		const cAck = await session("s-dead", 0, true);
		const qd = await ask(a, cAck, "never", 8);
		expect(await qd.waiting).toMatchObject({ event: "dead" });
		expect(pushes(cAck, qd.id)).toHaveLength(FAST.maxAttempts);
		expect(
			(await inbox(a)).messages.some(
				(m) => m.from.name === "pulsar" && m.body.includes(qd.id),
			),
		).toBe(true);
	});

	test("ttl expiry, idempotency, daemon restart mid-flight & 1.x ack/nack", async () => {
		const { a, b, q } = await pair("answer once", true);
		const f1 = await reply(b, q.id, "42");
		const f2 = await reply(b, q.id, "42");
		expect(f2.message.id).toBe(f1.message.id);
		await b.call("ack", { messageId: q.id, via: "extension" });
		expect((await rcpt(a, q.id)).state).toBe("replied");
		expect((await rejectionOf(reply(b, q.id, "43"))).message).toContain(
			"already answered",
		);

		const plain = await send(a, b, "1x-msg");
		await b.call("nack", { messageId: plain.message.id, reason: "busy" });
		expect((await inbox(b)).messages.map((m) => m.body)).toContain("1x-msg");

		const qRestart = await ask(a, b, "survive", 30);
		await gotPush(b, qRestart.id);
		for (const c of clients.splice(0)) c.close();
		await daemon.stop();
		daemon = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
			delivery: { ...FAST, ttlMs: 500 },
		});
		expect(await daemon.start()).toBe(true);
		const a2 = await session("s-a");
		const waiting = waitR(a2, qRestart.id, 10);
		waiting.catch(() => {});
		const b2 = await session("s-b", 0, true);
		await gotPush(b2, qRestart.id);
		await reply(b2, qRestart.id, "made it");
		expect((await waiting).message!.body).toBe("made it");

		const qExp = await ask(a2, b2, "expire", 8);
		await b2.kill();
		expect(await qExp.waiting).toMatchObject({ event: "dead" });
		expect((await rcpt(a2, qExp.id)).state).toBe("expired");
	});
});
