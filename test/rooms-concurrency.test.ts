import { afterEach, describe, expect, test } from "bun:test";
import { formatBlock } from "../src/blocks.ts";
import { RpcError } from "../src/rpc.ts";
import { until } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";

describe("Room optimistic concurrency, idempotency, blocks, provenance, and inbound=replies", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const fn of cleanups.splice(0)) await fn();
	});

	test("rooms.post enforces afterSeq, deduplicates idempotencyKey, validates blocks, and enforces author-only labels", async () => {
		const { service, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const alice = attachExtension({
			sessionId: "s_alice",
			name: "alice",
			cwd: process.cwd(),
		});
		const bob = attachExtension({
			sessionId: "s_bob",
			name: "bob",
			cwd: process.cwd(),
		});

		const first = await service.rooms.post(alice.agent, "collab", {
			body: `Landed it!\n\n${formatBlock("git-commit@1", { sha: "cd611dcc", branch: "main" })}`,
			idempotencyKey: "k-1",
			provenance: { actor: alice.agent.id, via: "cli", source: "git" },
			labels: { "pulsar.author.kind": "status", topic: "release" },
		});
		expect(first.roomMessage.seq).toBe(1);
		expect(first.roomMessage.blocks).toEqual([
			{
				schema: "git-commit",
				version: 1,
				data: { sha: "cd611dcc", branch: "main" },
			},
		]);
		expect(first.roomMessage.provenance).toEqual({
			actor: alice.agent.id,
			via: "cli",
			source: "git",
		});
		expect(first.roomMessage.labels).toEqual({
			"pulsar.author.kind": "status",
			topic: "release",
		});

		// Retry with same idempotencyKey returns existing message without duplicating
		const retry = await service.rooms.post(alice.agent, "collab", {
			body: "duplicate retry body",
			idempotencyKey: "k-1",
		});
		expect(retry.deduplicated).toBe(true);
		expect(retry.roomMessage.id).toBe(first.roomMessage.id);
		expect(service.rooms.get("collab").messages).toHaveLength(1);

		// Invalid block rejected
		await expect(
			service.rooms.post(alice.agent, "collab", {
				body: formatBlock("git-commit@1", { sha: "bad" }),
			}),
		).rejects.toThrow(/Invalid structured block/i);

		// Non-author cannot update pulsar.author.* label
		expect(() =>
			service.rooms.updateMessageLabels(
				"collab",
				first.roomMessage.id,
				bob.agent.id,
				{ "pulsar.author.kind": "spoof" },
			),
		).toThrow(/author-only/i);

		// Non-author can set regular label; author can set pulsar.author.* label
		expect(
			service.rooms.updateMessageLabels(
				"collab",
				first.roomMessage.id,
				bob.agent.id,
				{ reviewed: "yes" },
			).labels,
		).toMatchObject({ reviewed: "yes", "pulsar.author.kind": "status" });

		// Stale afterSeq rejected with conflict/newer_message and newerMessages payload
		let conflictErr: unknown;
		try {
			await service.rooms.post(bob.agent, "collab", {
				body: "stale post",
				afterSeq: 0,
			});
		} catch (e) {
			conflictErr = e;
		}
		expect(conflictErr).toBeInstanceOf(RpcError);
		expect((conflictErr as RpcError).code).toBe("conflict");
		expect((conflictErr as RpcError).reason).toBe("newer_message");
		const newer = (
			(conflictErr as RpcError).data as {
				newerMessages?: Array<{ id: string }>;
			}
		)?.newerMessages;
		expect(newer?.map((m) => m.id)).toEqual([first.roomMessage.id]);

		// Matching afterSeq succeeds
		const second = await service.rooms.post(bob.agent, "collab", {
			body: "fresh post",
			afterSeq: 1,
		});
		expect(second.roomMessage.seq).toBe(2);
	});

	test("router inbound=replies holds unsolicited messages and delivers replies", async () => {
		const { service, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const alice = attachExtension({
			sessionId: "s_rep_a",
			name: "alice",
			cwd: process.cwd(),
		});
		const bob = attachExtension({
			sessionId: "s_rep_b",
			name: "bob",
			cwd: process.cwd(),
		});

		// Set directly on the live Agent until registry.setIdentity allowlists "replies".
		const bobLive = service.registry.find(bob.agent.id)!;
		bobLive.inbound = "replies";

		// Unsolicited message from alice -> held
		const unsolicited = (await service.handle(alice.caller, "send", {
			to: `agent:${bob.agent.id}`,
			body: "cold ping",
		})) as { receipts: Array<{ state: string; detail: string | null }> };
		expect(unsolicited.receipts[0]?.state).toBe("held");
		expect(unsolicited.receipts[0]?.detail).toContain("inbound=replies");

		// Bob sends a message to alice
		const opener = (await service.handle(bob.caller, "send", {
			to: `agent:${alice.agent.id}`,
			body: "question?",
		})) as { message: { id: string } };

		// Alice replies with reply RPC -> delivered/sent
		const reply = (await service.handle(alice.caller, "reply", {
			messageId: opener.message.id,
			body: "answer!",
		})) as { receipts: Array<{ state: string }> };
		expect(["sent", "delivered", "queued"]).toContain(reply.receipts[0]!.state);
		expect(reply.receipts[0]?.state).not.toBe("held");
	});

	test("a change from hold to replies delivers the held replies only", async () => {
		const { service, store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const alice = attachExtension({ sessionId: "s_h_a", name: "alice" }),
			bob = attachExtension({ sessionId: "s_h_b", name: "bob" }),
			policy = (inbound: string) =>
				service.handle(bob.caller, "set_identity", { inbound });
		const opener = (await service.handle(bob.caller, "send", {
			to: `agent:${alice.agent.id}`,
			body: "question?",
		})) as { message: { id: string } };
		await policy("hold");
		const cold = (await service.handle(alice.caller, "send", {
				to: `agent:${bob.agent.id}`,
				body: "cold ping",
			})) as { message: { id: string } },
			reply = (await service.handle(alice.caller, "reply", {
				messageId: opener.message.id,
				body: "answer!",
			})) as { message: { id: string } },
			state = (m: { message: { id: string } }) =>
				store.receipt(m.message.id, bob.agent.id)?.state;
		expect([state(cold), state(reply)]).toEqual(["held", "held"]);
		await policy("replies");
		await until(() => state(reply) !== "held");
		expect(state(cold)).toBe("held");
		expect(bob.pushes.map((p) => p.message.body)).toEqual(["answer!"]);
	});

	test("an old name still reaches an agent that renamed itself", async () => {
		const { service, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const { caller, agent } = attachExtension({ sessionId: "s_ren" }),
			old = service.registry.get(agent.id)!.name;
		await service.handle(caller, "set_identity", { name: "reviewer" });
		expect(service.registry.get(agent.id)?.name).toBe("reviewer");
		const peer = attachExtension({ sessionId: "s_ren_peer", name: "peer" });
		const sent = (await service.handle(peer.caller, "send", {
			to: `agent:${old}`,
			body: "still there?",
		})) as { receipts: Array<{ agentId: string }> };
		expect(sent.receipts.map((r) => r.agentId)).toEqual([agent.id]);
	});
});
