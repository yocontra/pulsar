import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { OFFLINE_INBOX_DETAIL } from "../src/receipt-label.ts";
import type { DeliveredMessage, Receipt } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { until } from "./helpers.ts";

setDefaultTimeout(30_000);
const DELIVERY = {
	tickMs: 25,
	ackTimeoutMs: 2_000,
	leaseMs: 5_000,
	backoffMs: 50,
	maxAttempts: 3,
	ttlMs: 6_000,
};
type Tracked = Omit<Receipt, "state"> & { state: string; attempt?: number };
type WaitResult = { event: string; message?: DeliveredMessage };

const {
		OWNER,
		tailnet,
		startNode: startFed,
		stopAll,
		agent: fedAgent,
	} = createFedHarness("dfed"),
	startNode = (name: string, opts: { features?: string[] } = {}) =>
		startFed(name, { service: () => ({ delivery: DELIVERY }), ...opts }),
	agent = (n: Node, name: string, sessionId: string, pid: number) => {
		const a = fedAgent(n, { name, sessionId, pid }, { autoInterrupt: false });
		return {
			...a,
			pushes: a.pushes as unknown as Array<{
				message: DeliveredMessage & { attempt?: number };
			}>,
			call: <T>(method: string, p: Record<string, unknown>) =>
				a.call(method, p) as Promise<T>,
		};
	},
	receiptOn = (n: Node, id: string) =>
		n.store.receiptsFor(id)[0] as unknown as Tracked | undefined;

let a: Node, b: Node, old: Node;
beforeAll(async () => {
	for (const name of ["a", "b", "old"]) tailnet.add(name);
	[a, b, old] = await Promise.all([
		startNode("a"),
		startNode("b"),
		startNode("old", {
			features: ["registry", "deliver", "receipts", "transcripts", "stop"],
		}),
	]);
});
afterAll(stopAll);

async function linked(from: Node, name: string) {
	await from.fed.discover();
	await until(
		() => from.service.registry.remoteAgents().some((x) => x.name === name),
		5000,
	);
	return from.service.registry.remoteAgents().find((x) => x.name === name)!;
}
async function sendAsk(
	from: ReturnType<typeof agent>,
	fromNode: Node,
	toName: string,
	body: string,
	target?: ReturnType<typeof agent>,
) {
	const remote = await linked(fromNode, toName),
		{ message } = await from.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body,
			expectReply: true,
		});
	if (target)
		await until(
			() => target.pushes.some((p) => p.message.id === message.id),
			10_000,
		);
	return message.id;
}

describe("redelivery across machines", () => {
	test("delivery unknown reconciles late affirmation & saved coverage flags unsupported peers", async () => {
		const alpha = agent(a, "alpha-unknown", "s-alpha-unknown", 921_001),
			target = agent(b, "target-unknown", "s-target-unknown", 921_002),
			id = await sendAsk(alpha, a, target.agent.name, "send once", target),
			home = b.store.receipt(id, target.agent.id)!;
		b.store.setReceipt({
			...home,
			state: "unknown",
			detail: "Delivery unknown: reply lost.",
			updatedAt: Date.now(),
		});
		b.store.setDelivery(id, target.agent.id, { dueAt: null });
		await until(() => receiptOn(a, id)?.state === "unknown", 5000);
		await target.call("ack", { messageId: id, via: "extension" });
		await until(() => receiptOn(a, id)?.state === "delivered", 5000);
		expect(target.pushes.filter((p) => p.message.id === id)).toHaveLength(1);
		alpha.close();
		target.close();

		const cov = agent(old, "archive-coverage", "archive-coverage", 921_003);
		await linked(a, cov.agent.name);
		const res = await a.service.messages.savedAcrossPool(
			"xylography",
			{ kind: "human", login: OWNER, node: "a" },
			20,
			new AbortController().signal,
		);
		expect([res.savedCoverage, res.savedLimited]).toMatchObject([
			expect.arrayContaining([
				expect.objectContaining({ machine: "a" }),
				expect.objectContaining({ machine: "old", status: "unsupported" }),
				expect.objectContaining({ machine: "b" }),
			]),
			true,
		]);
		cov.close();
	});

	test("B restarts on remote node -> home redelivers & reply settles A's ask; dead letter arrives as dead", async () => {
		const alpha = agent(a, "alpha", "s-alpha", 920_001),
			bravo = agent(b, "bravo", "s-bravo", 920_101),
			id = await sendAsk(alpha, a, "bravo", "which port?", bravo),
			waiting = alpha.call<WaitResult>("wait", {
				for: `reply:${id}`,
				timeoutSeconds: 10,
			});
		waiting.catch(() => {});
		bravo.close();
		await until(() => /come back/.test(receiptOn(a, id)?.detail ?? ""), 5000);
		const bravo2 = agent(b, "bravo", "s-bravo", 920_102);
		await until(() => bravo2.pushes.some((p) => p.message.id === id), 5000);
		await until(() => receiptOn(a, id)?.attempt === 2, 5000);
		await bravo2.call("reply", { messageId: id, body: "8443" });
		expect(await waiting).toMatchObject({
			event: "reply",
			message: { body: "8443" },
		});
		await until(() => receiptOn(a, id)?.state === "replied", 5000);
		expect(
			bravo.pushes.length +
				bravo2.pushes.filter((p) => p.message.id === id).length,
		).toBe(2);
		alpha.close();
		bravo2.close();

		const alpha2 = agent(a, "alpha2", "s-alpha2", 920_201),
			quiet = agent(b, "quiet", "s-quiet", 920_301),
			qid = await sendAsk(alpha2, a, "quiet", "you there?", quiet);
		quiet.close();
		expect(
			(
				await alpha2.call<WaitResult>("wait", {
					for: `reply:${qid}`,
					timeoutSeconds: 15,
				})
			).event,
		).toBe("dead");
		expect(["dead", "expired"]).toContain(receiptOn(a, qid)!.state);
		alpha2.close();
	});

	test("refused delivery settles wait & stays immutable; legacy peer pre-done & state down-mapping", async () => {
		const sender = agent(a, "ask-refused", "ask-refused", 920_281),
			recipient = agent(b, "refuse-ask", "refuse-ask", 920_282);
		await recipient.call("set_identity", { inbound: "refuse" });
		const id = await sendAsk(
				sender,
				a,
				recipient.agent.name,
				"check the queue",
			),
			params = { for: `reply:${id}`, timeoutSeconds: 3 };
		expect(await sender.call<WaitResult>("wait", params)).toMatchObject({
			event: "refused",
			receipt: { state: "refused" },
		});
		for (const method of ["msg.ack", "msg.nack"])
			expect(
				await recipient.call(method, {
					messageId: id,
					reason: "retry",
					retry: true,
				}),
			).toMatchObject({ state: "refused" });
		expect(
			a.store.setReceipt({
				...a.store.receiptsFor(id)[0]!,
				state: "delivered",
				updatedAt: Date.now(),
			}),
		).toBe(false);
		sender.close();
		recipient.close();

		const lSender = agent(a, "ask-legacy", "ask-legacy", 920_285),
			lRecip = agent(b, "reply-legacy", "reply-legacy", 920_286),
			lid = await sendAsk(
				lSender,
				a,
				lRecip.agent.name,
				"check the report",
				lRecip,
			),
			pending = lSender.call<WaitResult>("wait", {
				for: `reply:${lid}`,
				timeoutSeconds: 5,
			}),
			rcpt = b.store.receipt(lid, lRecip.agent.id)!,
			resp = await tailnet.request("b", "a", "/fed/v1/frames", {
				method: "POST",
				headers: { "x-pulsar-fed": "1", "content-type": "application/json" },
				body: JSON.stringify({
					frames: [
						{
							type: "receipts",
							messageId: lid,
							receipts: [{ ...rcpt, state: "done" }],
						},
					],
				}),
			});
		expect([await resp.json(), receiptOn(a, lid)?.state]).toMatchObject([
			{ results: [{ ok: true }] },
			"done",
		]);
		await lRecip.call("reply", { messageId: lid, body: "report ready" });
		expect(await pending).toMatchObject({
			event: "reply",
			message: { body: "report ready" },
		});
		expect(receiptOn(a, lid)?.state).toBe("done");
		lSender.close();
		lRecip.close();
	});

	test("a failed receipt ends the wait: an older peer's dead letter, and a peer that stays offline", async () => {
		const notices = (n: Node, sender: string, id: string) =>
			n.store
				.unread(sender)
				.filter((m) => m.fromId === "system:pulsar" && m.body.includes(id));
		// `old` does not announce the newer receipt states, so `b` sends it "failed".
		const asker = agent(old, "ask-old", "ask-old", 920_291),
			target = agent(b, "dies-old", "dies-old", 920_292),
			id = await sendAsk(asker, old, "dies-old", "still there?", target),
			waiting = asker.call<WaitResult>("wait", {
				for: `reply:${id}`,
				timeoutSeconds: 12,
			});
		target.close();
		expect(await waiting).toMatchObject({
			event: "dead",
			receipt: { state: "failed" },
		});
		await until(() => notices(old, asker.agent.id, id).length === 1);
		expect(notices(old, asker.agent.id, id)[0]!.body).toContain("failed");

		// The outbox gives up on a peer that did not come back.
		const local = agent(a, "ask-dark", "ask-dark", 920_294);
		await local.call("inbox", {});
		const now = Date.now();
		const base = {
			threadId: "t_dark",
			fromId: local.agent.id,
			fromName: local.agent.name,
			to: "agent:m-dark/x",
			body: "anyone?",
			priority: "normal" as const,
			replyTo: null,
			expectReply: true,
			createdAt: now,
			tracked: 2 as const,
		};
		a.store.addMessage({ ...base, id: "m_dark" });
		a.store.setReceipt({
			messageId: "m_dark",
			agentId: "m-dark/x",
			agentName: "x",
			state: "queued",
			via: "pool",
			detail: null,
			updatedAt: now,
		});
		const gaveUp = local.call<WaitResult>("wait", {
			for: "reply:m_dark",
			timeoutSeconds: 5,
		});
		a.store.outboxAdd("m-dark", "m_dark", ["x"], now + 60_000, now + 200);
		expect(await gaveUp).toMatchObject({
			event: "dead",
			receipt: { state: "failed" },
		});
		await until(() => notices(a, local.agent.id, "m_dark").length === 1);
		// Late proof that the peer did get the message still counts.
		expect(
			a.store.setReceipt({
				...a.store.receipt("m_dark", "m-dark/x")!,
				state: "delivered",
				updatedAt: now,
			}),
		).toBe(true);
		asker.close();
		local.close();
	});

	test("done waits for outbox reply, empty done proceeds, and offline remote sender queues reply in inbox", async () => {
		const sender = agent(a, "ask-result", "ask-result", 920_283);
		const recipient = agent(b, "send-result", "send-result", 920_284);
		const result = await sendAsk(
			sender,
			a,
			recipient.agent.name,
			"send the output",
			recipient,
		);
		const answer = sender.call<WaitResult>("wait", {
			for: `reply:${result}`,
			timeoutSeconds: 5,
		});
		await recipient.call("msg.done", {
			messageId: result,
			result: "all clear",
		});
		const reply = b.store.repliesTo(result)[0]!;
		b.store.outboxRetry(
			a.service.machineId,
			reply.id,
			Date.now() + 60_000,
			"delayed",
		);
		try {
			expect(receiptOn(a, result)?.state).not.toBe("done");
		} finally {
			b.store.outboxWake(a.service.machineId, Date.now());
		}
		expect(await answer).toMatchObject({
			event: "reply",
			message: { body: "all clear" },
		});
		await until(() => receiptOn(a, result)?.state === "done", 5000);
		sender.close();
		recipient.close();

		const offAsk = agent(a, "off-ask", "off-ask", 920_290),
			offWork = agent(b, "off-worker", "off-worker", 920_291),
			oid = await sendAsk(
				offAsk,
				a,
				offWork.agent.name,
				"deploy when ready",
				offWork,
			);
		offAsk.close();
		await until(
			() => a.service.registry.get(offAsk.agent.id)?.status === "gone",
			10_000,
		);
		await offWork.call("msg.done", {
			messageId: oid,
			result: "finished while away",
		});
		await until(() => a.store.repliesTo(oid).length === 1, 10_000);
		const offReply = a.store.repliesTo(oid)[0]!;
		expect(a.store.receipt(offReply.id, offAsk.agent.id)).toMatchObject({
			state: "queued",
			detail: OFFLINE_INBOX_DETAIL,
		});
		const offAsk2 = agent(a, "off-ask", "off-ask", 920_292);
		await until(
			() => offAsk2.pushes.some((p) => p.message.id === offReply.id),
			10_000,
		);
		offAsk2.close();
		offWork.close();
	});
});
