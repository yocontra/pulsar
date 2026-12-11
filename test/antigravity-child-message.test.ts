import { expect, test } from "bun:test";
import { cleanSubagentList } from "../src/federation/subagents.ts";
import { hash } from "../src/harnesses/acp-child-index.ts";
import { forParentBody } from "../src/service/subagents.ts";
import { withDaemon } from "./helpers.ts";
import { acpChildRecord, seedAcpChildren } from "./transcript-builders.ts";

const rootId = "44444444-1111-4222-8333-444455556666";
const left = "11111111-1111-4222-8333-444455556666";
const right = "22222222-1111-4222-8333-444455556666";

test("managed Antigravity can ask its parent to forward to the exact child; retries keep one parent receipt", () =>
	withDaemon(async ({ daemon }) => {
		const { service } = daemon;
		const parent = service.registry.upsert({
			harness: "antigravity",
			sessionId: rootId,
			name: "Parent",
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			tags: [],
			registered: false,
			meta: { acp: "1" },
		});
		seedAcpChildren(
			parent.harness,
			rootId,
			[left, right].map((sessionId) =>
				acpChildRecord(sessionId, {
					name: "Identical display name",
					state: "idle",
					startedAt: Date.now(),
					updatedAt: Date.now(),
					finishedAt: undefined,
				}),
			),
		);
		const child = `${parent.id}/sub:${hash(left)}`;
		const user = {
			kind: "human",
			login: "owner@example.test",
			node: "test",
		} as const;
		const listed = await service.subagents.get(child, user);
		expect(listed.parentMessageRecipient).toBe(left);
		expect(listed.messaging.mode).toBe("parent");
		await expect(
			service.app.send(user, { ids: [child], body: "exact sample" }),
		).rejects.toMatchObject({
			code: "subagent_unreachable",
		});
		const send = () =>
			service.app.send(user, {
				ids: [child],
				viaParent: true,
				body: "exact sample",
				clientId: "agt-forward-probe-1",
			});
		const [first, retry] = await Promise.all([send(), send()]);
		if (first.dryRun || retry.dryRun) throw new Error("Expected a real send");
		expect(first.message.id).toBe(retry.message.id);
		expect(first.message.fromId).toBe("user:owner@example.test");
		expect(first.message.body).toBe(
			`Use Antigravity send_message with Recipient "${left}" to forward the following message to your subagent.\n\nexact sample`,
		);
		expect(
			service.store.receiptsFor(first.message.id).map(({ agentId }) => agentId),
		).toEqual([parent.id]);
	}));

test("peer recipient must match the exact native key or managed key digest", () => {
	const parent = `antigravity:${rootId}`;
	const clean = (key: string, recipient: string) =>
		cleanSubagentList(
			{
				items: [
					{ id: `${parent}/sub:${key}`, parentMessageRecipient: recipient },
				],
			},
			"home",
			parent,
		).items[0]!;
	for (const key of [left, hash(left)]) {
		expect(clean(key, left).parentMessageRecipient).toBe(left);
		expect(forParentBody(clean(key, left), "payload")).toContain(
			`Recipient "${left}"`,
		);
		expect(clean(key, right).parentMessageRecipient).toBeUndefined();
		expect(clean(key, `${left}\n`).parentMessageRecipient).toBeUndefined();
	}
	expect(clean(hash(rootId), rootId).parentMessageRecipient).toBeUndefined();
});
