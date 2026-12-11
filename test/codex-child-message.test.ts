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

test("Codex parent forwarding binds managed root, child session, row key & single root receipt", () => {
	const [root, child, sibling] = [randomUUID(), randomUUID(), randomUUID()];
	const parent = `codex:${root}`;
	const composite = `${root}:subagent:${child}`;
	const sha = (v: string) => createHash("sha256").update(v).digest("hex");
	const key = sha(composite);
	expect(codexChildRecipient(parent, key, composite)).toBe(child);
	expect(codexChildRecipient(`peer/${parent}`, key, child)).toBe(child);
	for (const [p, k, id] of [
		[parent, key, sibling],
		[parent, key, `${sibling}:subagent:${child}`],
		[parent, child, child],
		[parent, sha(child), child],
		[parent, key, `${root}:subagent:${child}/x`],
		[parent, sha(`${root}:subagent:${root}`), root],
		[`claude:${root}`, key, child],
		[`codex:${sibling}`, key, child],
	])
		expect(codexChildRecipient(p!, k!, id)).toBeUndefined();
	expect(codexParentMessage(child)).toContain(
		`followup_task tool with target "${child}"`,
	);

	return withDaemon(async ({ daemon }) => {
		const { service } = daemon;
		const [r2, thread, sib] = [randomUUID(), randomUUID(), randomUUID()];
		const pAgent = service.registry.upsert({
			harness: "codex",
			sessionId: r2,
			name: "Parent",
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			tags: [],
			registered: false,
			meta: { acp: "1" },
		});
		const ids = [thread, sib].map((v) => `${r2}:subagent:${v}`);
		seedAcpChildren(
			"codex",
			r2,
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
		const id = `${pAgent.id}/sub:${hash(ids[0]!)}`;
		const row = await service.subagents.get(id, user);
		expect(row).toMatchObject({
			parentMessageRecipient: thread,
			messaging: { mode: "parent" },
			canForwardAttachments: true,
		});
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
				pAgent.id,
			).items[0]!;
		expect(mesh(thread)).toMatchObject({
			parentMessageRecipient: thread,
			canForwardAttachments: true,
		});
		expect(mesh(sib).parentMessageRecipient).toBeUndefined();
		expect(mesh(sib).canForwardAttachments).toBeUndefined();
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
		expect(first.receipts.map((r) => r.agentId)).toEqual([pAgent.id]);
	});
});
