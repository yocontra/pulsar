import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { cleanSubagentList } from "../src/federation/subagents.ts";
import { hash } from "../src/harnesses/acp-child-index.ts";
import {
	codexChildRecipient,
	codexParentMessage,
} from "../src/harnesses/codex-child-message.ts";
import { withDaemon } from "./helpers.ts";
import { acpChildRecord, seedAcpChildren } from "./transcript-builders.ts";

test("Codex parent forwarding binds the exact managed root, child session and public row key", () => {
	const root = randomUUID(),
		child = randomUUID(),
		sibling = randomUUID(),
		parent = `codex:${root}`;
	const composite = `${root}:subagent:${child}`,
		hash = (v: string) => createHash("sha256").update(v).digest("hex"),
		key = hash(composite);
	expect(codexChildRecipient(parent, key, composite)).toBe(child);
	expect(codexChildRecipient(`peer/${parent}`, key, child)).toBe(child);
	for (const [parentId, k, id] of [
		[parent, key, sibling],
		[parent, key, `${sibling}:subagent:${child}`],
		[parent, child, child],
		[parent, hash(child), child],
		[parent, key, `${root}:subagent:${child}/x`],
		[parent, hash(`${root}:subagent:${root}`), root],
		[`claude:${root}`, key, child],
		[`codex:${sibling}`, key, child],
	])
		expect(codexChildRecipient(parentId!, k!, id)).toBeUndefined();
	expect(codexParentMessage(child)).toContain(
		`followup_task tool with target "${child}"`,
	);
});

test("managed Codex parent forwarding keeps one root receipt across retries and verifies the recipient over mesh", () =>
	withDaemon(async ({ daemon }) => {
		const { service } = daemon;
		const root = randomUUID(),
			thread = randomUUID(),
			sibling = randomUUID();
		const parent = service.registry.upsert({
			harness: "codex",
			sessionId: root,
			name: "Parent",
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			tags: [],
			registered: false,
			meta: { acp: "1" },
		});
		const ids = [thread, sibling].map((v) => `${root}:subagent:${v}`);
		seedAcpChildren(
			"codex",
			root,
			ids.map((sessionId) =>
				acpChildRecord(sessionId, {
					name: "Duplicated title",
					state: "idle",
					startedAt: 12,
					updatedAt: 12,
					finishedAt: undefined,
				}),
			),
		);
		const user = {
			kind: "human",
			login: "fixture@example.test",
			node: "fixture",
		} as const;
		const id = `${parent.id}/sub:${hash(ids[0]!)}`;
		const row = await service.subagents.get(id, user);
		expect(row.parentMessageRecipient).toBe(thread);
		expect(row.messaging.mode).toBe("parent");
		expect(row.canForwardAttachments).toBe(true);
		const mesh = (recipient: string) =>
			cleanSubagentList(
				{
					items: [
						{
							...row,
							parentMessageRecipient: recipient,
							canForwardAttachments: true,
						},
					],
				},
				"peer",
				parent.id,
			).items[0]!;
		expect(mesh(thread).parentMessageRecipient).toBe(thread);
		expect(mesh(thread).canForwardAttachments).toBe(true);
		expect(mesh(sibling).parentMessageRecipient).toBeUndefined();
		expect(mesh(sibling).canForwardAttachments).toBeUndefined();
		await expect(
			service.app.send(user, { ids: [id], body: "forward probe" }),
		).rejects.toMatchObject({ code: "subagent_unreachable" });
		const send = () =>
			service.app.send(user, {
				ids: [id],
				body: "forward probe",
				viaParent: true,
				clientId: "codex-relay-probe",
			});
		const [first, retry] = await Promise.all([send(), send()]);
		if (first.dryRun || retry.dryRun) throw Error("Expected actual send");
		expect(first.message.id).toBe(retry.message.id);
		expect(first.message.body).toBe(
			`${codexParentMessage(thread)}\n\nforward probe`,
		);
		expect(first.receipts.map((r) => r.agentId)).toEqual([parent.id]);
	}));
