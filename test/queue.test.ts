import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRIVERS, type HarnessDriver } from "../src/harnesses/index.ts";
import type { Principal } from "../src/service/caller.ts";
import type { Message, Registration } from "../src/types.ts";
import { until } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";

const USER: Principal = {
		kind: "human",
		login: "me@example.com",
		node: "iphone",
	},
	VERIFIED: Principal = { ...USER, verified: true };

function setup(path = ":memory:") {
	const rig = createServiceRig({ db: path }),
		{ store, service } = rig,
		connect = (role: "extension" | "mcp", over: Partial<Registration> = {}) => {
			const c = rig.attachExtension({ role, ...over });
			return {
				caller: c.caller,
				agent: c.agent,
				pushes: c.pushes,
				close: c.close,
			};
		},
		userSend = async (
			to: string,
			body: string,
			p: Principal = USER,
			priority: "urgent" | "normal" | "fyi" = "normal",
		) =>
			(
				(await service.app.send(p, {
					ids: [to],
					body,
					priority,
					dryRun: false,
				})) as { message: Message }
			).message;
	return {
		store,
		service,
		connect,
		userSend,
		list: (agentId: string, p: Principal = USER) =>
			service.queue.list(p, agentId).then((l) => l.items),
		done: rig.close,
	};
}

describe("outbound queue", () => {
	test("inbox, extension, retry backoff & busy queue states", async () => {
		const t = setup();
		try {
			const inbox = t.connect("mcp"),
				m = await t.userSend(inbox.agent.id, "hello there"),
				ext = t.connect("extension");
			expect(await t.list(inbox.agent.id)).toMatchObject([
				{
					messageId: m.id,
					state: "next-turn",
					mine: true,
					canWithdraw: true,
					canEdit: true,
					canPromote: false,
				},
			]);
			await t.userSend(ext.agent.id, "straight in");
			expect([ext.pushes.length, await t.list(ext.agent.id)]).toEqual([1, []]);
		} finally {
			t.done();
		}

		const r = setup();
		let pushes = 0;
		const driver: HarnessDriver = {
			id: "queue-retry-fixture",
			label: "Retry fixture",
			matchProcess: () => false,
			push: {
				canPush: () => true,
				deliver: async () => {
					pushes++;
					return { ok: false, via: "fixture", detail: "Session unavailable" };
				},
			},
		};
		DRIVERS.push(driver);
		try {
			const { agent } = r.connect("mcp", { harness: driver.id }),
				target = r.service.registry.get(agent.id)!,
				{ message } = await r.service.mailbox.send(
					r.service.registry.operator(),
					{
						to: `agent:${agent.id}`,
						body: "when you return",
						priority: "normal",
						replyTo: null,
						expectReply: true,
					},
					[target],
				),
				pending = () => r.store.pendingDelivery(message.id, agent.id)!;
			expect([pushes, pending().dueAt, await r.list(agent.id)]).toMatchObject([
				1,
				message.createdAt + r.service.deliveries.config.ttlMs,
				[{ state: "next-turn", dueAt: null }],
			]);
			await r.service.deliveries.nack(target, message.id, "try later", true);
			await r.service.deliveries.tick(pending().dueAt!);
			expect([pushes, await r.list(agent.id)]).toMatchObject([
				2,
				[{ state: "retrying", dueAt: pending().dueAt }],
			]);
		} finally {
			DRIVERS.splice(DRIVERS.indexOf(driver), 1);
			r.done();
		}

		const b = setup();
		try {
			const ext = b.connect("extension", { capabilities: ["steer"] }),
				{ registry, queue } = b.service;
			registry.idleSettleMs = 0;
			queue.start();
			const agent = registry.get(ext.agent.id)!;
			await b.service.handle(ext.caller, "set_status", { status: "busy" });
			const m1 = await b.userSend(agent.id, "first"),
				m2 = await b.userSend(agent.id, "old text"),
				m3 = await b.userSend(agent.id, "withdraw");
			await b.userSend(agent.id, "quiet", USER, "fyi");
			expect(ext.pushes).toHaveLength(0);
			await queue.act(USER, agent.id, m2.id, "edit", { body: "edited" });
			await queue.act(USER, agent.id, m3.id, "withdraw");
			await queue.act(USER, agent.id, m1.id, "promote");
			expect(ext.pushes.map((p) => p.message.priority)).toEqual(["urgent"]);
			await b.service.handle(ext.caller, "set_status", { status: "idle" });
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(ext.pushes.map((p) => [p.message.id, p.message.body])).toEqual([
				[m1.id, "first"],
				[m2.id, "edited"],
			]);
		} finally {
			b.done();
		}
	});

	test("transcript delivery, held/edit/withdraw authority & promote", async () => {
		const t = setup();
		try {
			const { agent } = t.connect("extension"),
				msg = await t.userSend(agent.id, "in conversation", USER, "urgent"),
				state = () => t.store.receipt(msg.id, agent.id)?.state;
			t.store.confirmTranscriptDelivery("other", msg.id, 1);
			t.store.confirmTranscriptDelivery(agent.id, msg.id, 2);
			expect(state()).toBe("sent");
			t.store.confirmTranscriptDelivery(agent.id, msg.id, 1);
			expect([state(), await t.list(agent.id)]).toEqual(["delivered", []]);

			const held = t.connect("extension", { sessionId: "hold-s" });
			t.service.registry.get(held.agent.id)!.inbound = "hold";
			const asker = t.connect("mcp", {
					harness: "codex",
					sessionId: "asker-s",
				}),
				sender = t.service.registry.get(asker.agent.id)!,
				sent = await t.service.mailbox.send(sender, {
					to: `agent:${held.agent.id}`,
					body: "can you check?",
					priority: "normal",
					replyTo: null,
					expectReply: true,
				});
			expect(await t.list(held.agent.id)).toMatchObject([
				{
					state: "held",
					mine: false,
					canWithdraw: true,
					canPromote: true,
					canEdit: false,
				},
			]);
			await expect(
				t.service.queue.act(VERIFIED, held.agent.id, sent.message.id, "edit", {
					body: "hijack",
				}),
			).rejects.toMatchObject({ code: "forbidden" });
			await expect(
				t.service.queue.act(USER, held.agent.id, sent.message.id, "withdraw"),
			).rejects.toMatchObject({ code: "session_required" });
			const waiting = t.service.waiters.add(
				asker.caller,
				sender.id,
				"reply",
				sent.message.id,
				5000,
			);
			expect(
				(
					await t.service.queue.act(
						VERIFIED,
						held.agent.id,
						sent.message.id,
						"withdraw",
					)
				).receipt?.state,
			).toBe("withdrawn");
			expect(await waiting).toMatchObject({ event: "withdrawn" });

			const inbox = t.connect("mcp", { sessionId: "inb-s" }),
				mine = await t.userSend(inbox.agent.id, "frist draft");
			await expect(
				t.service.queue.act(USER, inbox.agent.id, mine.id, "promote"),
			).rejects.toMatchObject({ code: "unsupported" });
			await t.service.queue.act(USER, inbox.agent.id, mine.id, "edit", {
				body: "  first draft  ",
			});
			expect(
				t.service.mailbox
					.inbox(t.service.registry.get(inbox.agent.id)!, true, 10)
					.messages.map((x) => x.body),
			).toEqual(["first draft"]);
		} finally {
			t.done();
		}
	});

	test("send now wakes a parked session, and uses the relay when no hook runs", async () => {
		const t = setup();
		try {
			const { registry, router } = t.service;
			const { agent } = t.connect("mcp", { harness: "antigravity" });
			const live = () => registry.get(agent.id)!;
			const relayed: string[] = [];
			const relay = {
				closed: new AbortController().signal,
				emit: (_event: string, data: { requestId: string; text: string }) => {
					relayed.push(data.text);
					queueMicrotask(() =>
						router.wakeResult(relay as never, {
							requestId: data.requestId,
							ok: true,
						}),
					);
				},
			};
			let connected = true;
			registry.hasNativeHook = () => true;
			registry.wakeRelay = () => (connected ? (relay as never) : undefined);
			router.hookGraceMs = 40;
			const receipt = (m: Message) => t.store.receipt(m.id, agent.id);
			const promote = (m: Message) =>
				t.service.queue.act(USER, agent.id, m.id, "promote");

			// An active turn takes it at the next hook, or by relay if none runs.
			registry.setStatus(live(), "busy");
			const active = await t.userSend(agent.id, "active turn");
			expect(receipt(active)?.via).toBe("pulsar-next-turn");
			await promote(active);
			expect(receipt(active)?.via).toBe("pulsar-native-steer");
			expect(relayed).toEqual([]);
			expect((await t.list(agent.id))[0]).toMatchObject({
				state: "steering",
				canPromote: false,
				canWithdraw: true,
			});
			// Repeated clicks must not restart the wait for the hook.
			for (let i = 0; i < 4; i++) {
				await Bun.sleep(15);
				if (receipt(active)?.state === "queued") await promote(active);
			}
			expect(relayed).toHaveLength(1);
			await until(() => receipt(active)?.state === "delivered");
			expect(receipt(active)).toMatchObject({
				state: "delivered",
				via: "native-wake",
			});
			expect(relayed).toHaveLength(1);

			// The end of the turn releases a message although background work runs.
			const waiting = await t.userSend(agent.id, "waits for the turn");
			registry.noteBetweenTurns(live(), true);
			await Bun.sleep(20);
			expect(receipt(waiting)?.state).toBe("delivered");
			expect(live().status).toBe("busy");
			const parked = await t.userSend(agent.id, "now", USER, "urgent");
			expect(receipt(parked)?.via).toBe("native-wake");
			expect(relayed).toHaveLength(3);

			// Without a relay nothing can start a turn, so do not offer it.
			connected = false;
			const stuck = await t.userSend(agent.id, "no relay");
			const item = (await t.list(agent.id)).find(
				(i) => i.messageId === stuck.id,
			);
			expect(item?.canPromote).toBe(false);
			expect(item?.why.promote).toContain("pulsar wake");
		} finally {
			t.done();
		}
	});

	test("pi-owned steer survives daemon restart & detects replacement owner", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-steer-receipt-")),
			path = join(dir, "test.db"),
			reg = (owner: string): Partial<Registration> => ({
				harness: "pi",
				sessionId: "steering-session",
				meta: {
					acp: "1",
					acpSteer: "1",
					acpPiOwner: `${process.pid}.${owner}`,
				},
				capabilities: ["acks"],
			});
		let t = setup(path);
		try {
			let ext = t.connect("extension", reg("original"));
			const id = ext.agent.id,
				step = (messageId: string, phase: string) =>
					t.service.handle(ext.caller, "acp.pi.steer", { messageId, phase }),
				sent = (await t.service.app.send(USER, {
					ids: [id],
					body: "held by Pi",
					priority: "urgent",
					expectReply: true,
				})) as { message: Message },
				message = sent.message.id;
			expect(await step(message, "reserve")).toEqual({ ok: true });
			expect(await t.list(id)).toMatchObject([
				{
					messageId: message,
					state: "steering",
					canEdit: false,
					canPromote: false,
					canWithdraw: false,
				},
			]);
			await expect(
				t.service.queue.apply(VERIFIED, id, message, "withdraw", {
					verified: true,
				}),
			).rejects.toMatchObject({ code: "conflict" });

			t.done();
			t = setup(path);
			await t.service.deliveries.tick(Date.now() + 6_000);
			expect(t.store.receipt(message, id)?.state).toBe("sent");
			ext = t.connect("extension", reg("original"));
			await t.service.deliveries.tick(Date.now() + 12_000);
			expect(ext.pushes).toEqual([]);
			await step(message, "later");
			expect(t.store.receipt(message, id)).toMatchObject({
				state: "delivered",
				via: "acp",
				detail: expect.stringContaining("in a later turn"),
			});

			const lost = await t.userSend(id, "bridge exited", USER, "urgent");
			expect(await step(lost.id, "reserve")).toEqual({ ok: true });
			ext.close();
			ext = t.connect("extension", reg("replacement"));
			await step(lost.id, "later");
			await t.service.deliveries.tick(Date.now() + 6_000);
			expect(t.store.receipt(lost.id, id)).toMatchObject({
				state: "unknown",
				detail: expect.stringMatching(/delivery is unknown/i),
			});
		} finally {
			t.done();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
