import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import type { Message } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { errorCodeOf as code, until } from "./helpers.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(20_000);
const {
	USER,
	tailnet,
	originOf,
	startNode: startFedNode,
	stopAll,
	discoverAll,
	agent,
	enrollOn,
} = createFedHarness("queue");
const startNode = (name: string) =>
	startFedNode(name, { intervals: { missed: 2, requestTimeoutMs: 1000 } });

let home: Node;
let relay: Node;
let inboxId: string;
let codexId: string;
let phone: SoftAuthenticator;
const address = () => `${home.service.machineId}/${inboxId}`;
const sendFromRelay = async (body: string) =>
	(
		(await relay.service.app.send(USER, {
			ids: [address()],
			body,
			priority: "normal",
			dryRun: false,
		})) as { message: Message }
	).message;

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	relay = await startNode("relay");
	inboxId = agent(home, { name: "india", role: "mcp" }).agent.id;
	codexId = agent(home, { name: "charlie", harness: "codex", role: "mcp" })
		.agent.id;
	await discoverAll();
	await until(() => relay.service.registry.find(address()) !== undefined, 5000);
	phone = await enrollOn(home);
});
afterAll(stopAll);

describe("remote agent queue", () => {
	test("lists home queue; own message edits and withdraws; peer message requires passkey", async () => {
		const m = await sendFromRelay("frist");
		await until(
			() => home.store.receipt(m.id, inboxId)?.state === "queued",
			5000,
		);
		const item = (await relay.service.queue.list(USER, address())).items.find(
			(i) => i.messageId === m.id,
		)!;
		expect(item).toMatchObject({
			agentId: address(),
			where: "home",
			mine: true,
			state: "next-turn",
			canEdit: true,
			canWithdraw: true,
		});

		await relay.service.queue.act(USER, address(), m.id, "edit", {
			body: "first",
		});
		expect(home.store.getMessage(m.id)?.body).toBe("first");
		expect(relay.store.getMessage(m.id)?.body).toBe("first");

		const r = await relay.service.queue.act(USER, address(), m.id, "withdraw");
		expect(r.receipt?.state).toBe("withdrawn");
		expect(home.store.receipt(m.id, inboxId)?.state).toBe("withdrawn");
		await until(
			() => relay.store.receipt(m.id, address())?.state === "withdrawn",
			5000,
		);
		expect(
			(await relay.service.queue.list(USER, address())).items.some(
				(i) => i.messageId === m.id,
			),
		).toBe(false);

		const sent = await home.service.mailbox.send(
			home.service.registry.get(codexId)!,
			{
				to: `agent:${inboxId}`,
				body: "codex asks",
				priority: "normal",
				replyTo: null,
				expectReply: false,
			},
		);
		const id = sent.message.id;
		expect(
			(await relay.service.queue.list(USER, address())).items.find(
				(i) => i.messageId === id,
			),
		).toMatchObject({ mine: false, canEdit: false });
		expect(
			await code(relay.service.queue.act(USER, address(), id, "withdraw")),
		).toBe("forbidden");
		expect(
			await code(
				relay.service.queue.act(USER, address(), id, "edit", { body: "x" }),
			),
		).toBe("forbidden");

		const options = (await relay.service.acting.options(
			USER,
			"queue.withdraw",
			{ agent: address() },
			{ messageId: id },
		)) as { challenge: string };
		const assertion = phone.assert(options, { origin: originOf("relay") });
		expect(
			(
				await relay.service.queue.act(USER, address(), id, "withdraw", {
					assertion,
				})
			).receipt?.state,
		).toBe("withdrawn");
		expect(home.store.receipt(id, inboxId)?.state).toBe("withdrawn");
		expect(home.store.auditLog(20).map((a) => a.op)).toContain(
			"queue.withdraw.relayed",
		);
	}, 15_000);

	test("offline outbox: withdraw locally before sending, conflict while sending", async () => {
		tailnet.setOnline("home", false);
		const peer = home.service.machineId;
		try {
			await until(
				() => relay.service.registry.pool?.machine(peer)?.link !== "tailnet",
				5000,
			);
			const m = await sendFromRelay("for later");
			const list = await relay.service.queue.list(USER, address());
			// A sentence for the person, and a code for programs: no raw error.
			expect(list.partial).toMatch(/could not be loaded\. .+\.$/);
			expect(list.partial).not.toMatch(/did not answer:|pool links/);
			expect(["no_links", "machine_silent"]).toContain(list.partialCode!);
			for (const i of list.items)
				for (const why of Object.values(i.why)) expect(why).toMatch(/\.$/);
			expect(list.items.find((i) => i.messageId === m.id)).toMatchObject({
				where: "outbox",
				state: "offline",
				mine: true,
				canPromote: false,
				canWithdraw: true,
				canEdit: true,
			});
			expect(
				await code(relay.service.queue.act(USER, address(), m.id, "promote")),
			).toBe("unreachable");
			expect(
				(await relay.service.queue.act(USER, address(), m.id, "withdraw"))
					.receipt?.state,
			).toBe("withdrawn");
			expect(relay.store.outboxFor(peer)).toEqual([]);

			const m2 = await sendFromRelay("racing the flush");
			relay.store.outboxMarkSending(peer, [m2.id], true);
			expect(
				await code(relay.service.queue.act(USER, address(), m2.id, "withdraw")),
			).toBe("conflict");
			expect(
				await code(
					relay.service.queue.act(USER, address(), m2.id, "edit", {
						body: "changed",
					}),
				),
			).toBe("conflict");
			expect(relay.store.getMessage(m2.id)?.body).toBe("racing the flush");
			relay.store.outboxMarkSending(peer, [m2.id], false);
			expect(
				(await relay.service.queue.act(USER, address(), m2.id, "withdraw"))
					.receipt?.state,
			).toBe("withdrawn");

			tailnet.setOnline("home", true);
			await until(
				() => relay.service.registry.pool?.machine(peer)?.link === "tailnet",
				5000,
			);
			await new Promise((r) => setTimeout(r, 150));
			expect(home.store.getMessage(m.id)).toBeNull();
		} finally {
			tailnet.setOnline("home", true);
		}
	});
});
