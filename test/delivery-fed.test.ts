/**
 * Durable delivery across machines.
 * The home node owns redelivery; the sender's node only sees receipts.
 */
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Federation,
	type FederationIntervals,
} from "../src/federation/index.ts";
import { PoolMembers } from "../src/federation/members.ts";
import { OFFLINE_INBOX_DETAIL } from "../src/receipt-label.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import type { DeliveredMessage, Receipt } from "../src/types.ts";
import { FakeTailnet } from "./fake-tailnet.ts";
import { registration, until } from "./helpers.ts";

setDefaultTimeout(30_000);

const OWNER = "me@example.com";
const INTERVALS: Partial<FederationIntervals> = {
	discoverMs: 150,
	heartbeatMs: 200,
	missed: 5,
	coalesceMs: 30,
	linkIdleMs: 60_000,
	outboxTickMs: 40,
	receiptTickMs: 40,
	requestTimeoutMs: 2000,
};
const DELIVERY = {
	tickMs: 25,
	ackTimeoutMs: 2_000,
	leaseMs: 5_000,
	backoffMs: 50,
	maxAttempts: 3,
	/** Short, so a session that never returns expires within a test. */
	ttlMs: 6_000,
};

type Tracked = Omit<Receipt, "state"> & {
	state: string;
	attempt?: number;
	result?: string | null;
};
type WaitResult = { event: string; message?: DeliveredMessage };

const tailnet = new FakeTailnet();
const nodes: Node[] = [];

interface Node {
	name: string;
	dir: string;
	store: Store;
	service: PulsarService;
	http: HttpTransport;
	fed: Federation;
}

/** One node. `features` overrides hello's feature list (an older peer). */
async function startNode(
	name: string,
	opts: { features?: string[] } = {},
): Promise<Node> {
	const dir = mkdtempSync(join(tmpdir(), `pulsar-dfed-${name}-`));
	const store = new Store(join(dir, "pulsar.db"));
	const service = new PulsarService({
		store,
		scan: false,
		machine: name,
		push: { keyFile: join(dir, "vapid.json") },
		approvals: { probe: () => null },
		delivery: DELIVERY,
	});
	const http = new HttpTransport(service, {
		identity: tailnet.identity,
		owner: OWNER,
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: null,
		hub: { coalesceMs: 30 },
	});
	await http.listen();
	// `features`: a peer without `receipts2` (an older Pulsar).
	const fed = new Federation(service, {
		tailnet: tailnet.view(name),
		members: new PoolMembers(null),
		intervals: INTERVALS,
		...(opts.features ? { features: opts.features } : {}),
	});
	http.fed = fed;
	if (!tailnet.nodes.has(name)) tailnet.add(name);
	tailnet.serve(name, http.app, http.port, 7337);
	service.start();
	await fed.start();
	const node = { name, dir, store, service, http, fed };
	nodes.push(node);
	return node;
}

/** An extension-role agent on `n`; `close` ends its session. */
function agent(n: Node, name: string, sessionId: string, pid: number) {
	const controller = new AbortController();
	const pushes: Array<{ message: DeliveredMessage & { attempt?: number } }> =
		[];
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: controller.signal,
		emit: (event, data) => {
			if (event === "push")
				pushes.push(
					data as { message: DeliveredMessage & { attempt?: number } },
				);
		},
	};
	n.service.attach(caller);
	n.service.setRole(caller, "extension");
	const a = n.service.registerAgent(
		caller,
		registration({ name, sessionId, pid, project: "demo", cwd: "/work/demo" }),
	);
	return {
		agent: a,
		pushes,
		call: <T>(method: string, p: Record<string, unknown>) =>
			n.service.handle(caller, method, p) as Promise<T>,
		close: () => controller.abort(),
	};
}

let a: Node;
let b: Node;
let old: Node;

beforeAll(async () => {
	for (const name of ["a", "b", "old"]) tailnet.add(name);
	a = await startNode("a");
	b = await startNode("b");
	old = await startNode("old", {
		features: ["registry", "deliver", "receipts", "transcripts", "stop"],
	});
});

afterAll(async () => {
	for (const n of nodes.splice(0)) {
		n.fed.stop();
		n.service.stop();
		await n.http.close();
		n.store.close();
		rmSync(n.dir, { recursive: true, force: true });
	}
});

async function linked(from: Node, name: string) {
	await from.fed.discover();
	await until(
		() => from.service.registry.remoteAgents().some((x) => x.name === name),
		5000,
	);
	return from.service.registry.remoteAgents().find((x) => x.name === name)!;
}

const receiptOn = (n: Node, id: string) =>
	n.store.receiptsFor(id)[0] as unknown as Tracked | undefined;

describe("redelivery across machines", () => {
	test("federation carries delivery unknown then reconciles an exact late affirmation", async () => {
		const alpha = agent(a, "alpha-unknown", "s-alpha-unknown", 921_001);
		const target = agent(b, "target-unknown", "s-target-unknown", 921_002);
		const remote = await linked(a, target.agent.name);
		const sent = await alpha.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "send once",
			expectReply: true,
		});
		const id = sent.message.id;
		await until(() => target.pushes.some((p) => p.message.id === id), 5000);
		const home = b.store.receipt(id, target.agent.id)!;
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
	});

	test("saved message coverage includes peers without archive search support", async () => {
		const target = agent(old, "archive-coverage", "archive-coverage", 921_003);
		await linked(a, target.agent.name);
		const result = await a.service.messages.savedAcrossPool(
			"xylography",
			{ kind: "human", login: OWNER, node: "a" },
			20,
			new AbortController().signal,
		);
		expect(result.savedCoverage).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ machine: "a" }),
				expect.objectContaining({ machine: "old", status: "unsupported" }),
				expect.objectContaining({ machine: "b" }),
			]),
		);
		expect(result.savedLimited).toBe(true);
		target.close();
	});

	test("B on another node restarts its session: its home node redelivers; A's ask gets the reply", async () => {
		const alpha = agent(a, "alpha", "s-alpha", 920_001);
		const bravo = agent(b, "bravo", "s-bravo", 920_101);
		const remote = await linked(a, "bravo");
		const sent = await alpha.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "which port?",
			expectReply: true,
		});
		const id = sent.message.id;
		const waiting = alpha.call<WaitResult>("wait", {
			for: `reply:${id}`,
			timeoutSeconds: 10,
		});
		waiting.catch(() => {});
		await until(() => bravo.pushes.some((p) => p.message.id === id), 5000);
		bravo.close();
		// The receipt on A says why it waits.
		await until(() => /come back/.test(receiptOn(a, id)?.detail ?? ""), 5000);

		const bravo2 = agent(b, "bravo", "s-bravo", 920_102);
		await until(() => bravo2.pushes.some((p) => p.message.id === id), 5000);
		expect(bravo2.pushes[0]!.message.attempt).toBe(2);
		await until(() => receiptOn(a, id)?.attempt === 2, 5000);

		await bravo2.call("reply", { messageId: id, body: "8443" });
		const answer = await waiting;
		expect(answer.event).toBe("reply");
		expect(answer.message!.body).toBe("8443");
		await until(() => receiptOn(a, id)?.state === "replied", 5000);
		// The sender's outbox never pushed it again; only the home node did.
		expect(
			bravo.pushes.length +
				bravo2.pushes.filter((p) => p.message.id === id).length,
		).toBe(2);
		alpha.close();
		bravo2.close();
	});

	test("a refused delivery settles waits at the sender before and after the peer's receipt", async () => {
		const sender = agent(a, "ask-refused", "ask-refused", 920_281);
		const recipient = agent(b, "refuse-ask", "refuse-ask", 920_282);
		await recipient.call("set_identity", { inbound: "refuse" });
		const remote = await linked(a, recipient.agent.name);
		const { message } = await sender.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "check the queue",
			expectReply: true,
		});
		const params = { for: `reply:${message.id}`, timeoutSeconds: 3 };
		const waiting = sender.call<WaitResult>("wait", params);
		expect(a.service.waiters.size).toBeGreaterThan(0);
		const expected = { event: "refused", receipt: { state: "refused" } };
		expect(await waiting).toMatchObject(expected);
		for (const method of ["msg.ack", "msg.nack"]) {
			expect(
				await recipient.call(method, {
					messageId: message.id,
					reason: "retry",
					retry: true,
				}),
			).toMatchObject({ state: "refused" });
		}
		const refused = a.store.receiptsFor(message.id)[0]!;
		expect(
			a.store.setReceipt({
				...refused,
				state: "delivered",
				updatedAt: Date.now(),
			}),
		).toBe(false);
		expect(await sender.call("wait", params)).toMatchObject(expected);
		sender.close();
		recipient.close();
	});

	test("a done receipt waits for its reply to cross the mesh; a completion without a reply proceeds", async () => {
		const sender = agent(a, "ask-result", "ask-result", 920_283);
		const recipient = agent(b, "send-result", "send-result", 920_284);
		const remote = await linked(a, recipient.agent.name);
		const ask = async (body: string) => {
			const { message } = await sender.call<{ message: { id: string } }>(
				"send",
				{
					to: `agent:${remote.name}`,
					body,
					expectReply: true,
				},
			);
			await until(
				() => recipient.pushes.some((p) => p.message.id === message.id),
				5000,
			);
			return message.id;
		};
		const result = await ask("send the output");
		const completed = await ask("finish quietly");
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
			await recipient.call("msg.done", { messageId: completed });
			expect(
				await sender.call("wait", {
					for: `reply:${completed}`,
					timeoutSeconds: 3,
				}),
			).toMatchObject({ event: "done" });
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
	});

	test("an older peer can send its done receipt before the reply", async () => {
		const sender = agent(a, "ask-legacy", "ask-legacy", 920_285);
		const recipient = agent(b, "reply-legacy", "reply-legacy", 920_286);
		const remote = await linked(a, recipient.agent.name);
		const { message } = await sender.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "check the report",
			expectReply: true,
		});
		await until(
			() => recipient.pushes.some((p) => p.message.id === message.id),
			5000,
		);
		const params = { for: `reply:${message.id}`, timeoutSeconds: 5 };
		const pending = sender.call<WaitResult>("wait", params);
		const receipt = b.store.receipt(message.id, recipient.agent.id)!;
		const response = await tailnet.request("b", "a", "/fed/v1/frames", {
			method: "POST",
			headers: { "x-pulsar-fed": "1", "content-type": "application/json" },
			body: JSON.stringify({
				frames: [
					{
						type: "receipts",
						messageId: message.id,
						receipts: [{ ...receipt, state: "done" }],
					},
				],
			}),
		});
		expect(await response.json()).toMatchObject({ results: [{ ok: true }] });
		expect(receiptOn(a, message.id)?.state).toBe("done");
		const late = sender.call<WaitResult>("wait", params);
		await recipient.call("reply", {
			messageId: message.id,
			body: "report ready",
		});
		for (const wait of [pending, late])
			expect(await wait).toMatchObject({
				event: "reply",
				message: { body: "report ready" },
			});
		expect(receiptOn(a, message.id)?.state).toBe("done");
		sender.close();
		recipient.close();
	});

	test("a dead letter on the home node comes back as `dead`; the origin settles the ask", async () => {
		const alpha = agent(a, "alpha2", "s-alpha2", 920_201);
		const quiet = agent(b, "quiet", "s-quiet", 920_301);
		const remote = await linked(a, "quiet");
		const sent = await alpha.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "you there?",
			expectReply: true,
		});
		const id = sent.message.id;
		// Session gone for good: its tracked message expires or dies at home.
		await until(() => quiet.pushes.length === 1, 5000);
		quiet.close();
		const answer = await alpha.call<WaitResult>("wait", {
			for: `reply:${id}`,
			timeoutSeconds: 15,
		});
		expect(answer.event).toBe("dead");
		expect(["dead", "expired"]).toContain(receiptOn(a, id)!.state);
		alpha.close();
	});

	test("an older peer (no `receipts2`) gets new states mapped down", async () => {
		const sender = agent(old, "elder", "s-elder", 920_401);
		const worker = agent(b, "worker", "s-worker", 920_501);
		const remote = await linked(old, "worker");
		const sent = await sender.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "take this on",
			expectReply: true,
		});
		const id = sent.message.id;
		await until(() => worker.pushes.some((p) => p.message.id === id), 10_000);
		await worker.call("msg.ack", { messageId: id });
		await until(() => receiptOn(old, id)?.state === "read", 10_000);
		await worker.call("msg.done", { messageId: id, result: "ok" });
		await until(() => receiptOn(old, id)?.state === "replied", 10_000);
		sender.close();
		worker.close();
	});

	test("done with result to an offline remote sender queues in its inbox on its home node", async () => {
		const sender = agent(a, "off-ask", "off-ask", 920_290);
		const recipient = agent(b, "off-worker", "off-worker", 920_291);
		const remote = await linked(a, recipient.agent.name);
		const { message } = await sender.call<{ message: { id: string } }>("send", {
			to: `agent:${remote.name}`,
			body: "deploy when ready",
			expectReply: true,
		});
		await until(
			() => recipient.pushes.some((p) => p.message.id === message.id),
			10_000,
		);
		sender.close();
		await until(
			() => a.service.registry.get(sender.agent.id)?.status === "gone",
			10_000,
		);
		await recipient.call("msg.done", {
			messageId: message.id,
			result: "finished while away",
		});
		await until(() => a.store.repliesTo(message.id).length === 1, 10_000);
		const reply = a.store.repliesTo(message.id)[0]!;
		const r = a.store.receipt(reply.id, sender.agent.id)!;
		expect(r.state).toBe("queued");
		expect(r.detail).toBe(OFFLINE_INBOX_DETAIL);
		const sender2 = agent(a, "off-ask", "off-ask", 920_292);
		await until(
			() => sender2.pushes.some((p) => p.message.id === reply.id),
			10_000,
		);
		sender2.close();
		recipient.close();
	});
});
