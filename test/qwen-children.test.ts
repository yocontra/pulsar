import { expect, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../src/harnesses/acp-child-index.ts";
import { qwenProject } from "../src/harnesses/acp-qwen-steering.ts";
import {
	parentMessageInstruction,
	parentMessageRecipient,
} from "../src/harnesses/parent-message.ts";
import {
	qwenChildEvents,
	qwenManagedChildren,
} from "../src/harnesses/qwen-children.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import { newParseState } from "../src/transcripts/types.ts";
import {
	agentClient,
	registration,
	restoreEnv,
	startDaemon,
} from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

test("Qwen child archive parses only target child and redacts credentials/signatures", () => {
	const actor = "general-purpose-call-1";
	const row = (type: string, part: object, fields: object = {}) =>
		JSON.stringify({
			sessionId: "one",
			agentId: actor,
			cwd: "/work",
			isSidechain: true,
			uuid: crypto.randomUUID(),
			timestamp: "2026-11-30T12:00:00Z",
			type,
			message: { parts: [part] },
			...fields,
		});
	const chunk = [
		row("user", { text: "request" }),
		row("assistant", {
			functionCall: {
				id: "c",
				name: "mcp__pulsar__inbox",
				args: { _pulsarQwen: "credential" },
			},
		}),
		row("tool_result", {
			functionResponse: {
				id: "c",
				name: "mcp__pulsar__inbox",
				response: { output: "one message" },
			},
		}),
		row("assistant", {
			text: "visible thought",
			thought: true,
			thoughtSignature: "private-signature",
		}),
		row("assistant", { text: "reply" }),
		...[
			{ agentId: "other" },
			{ sessionId: "other" },
			{ cwd: "/other" },
			{ isSidechain: false },
		].map((f) => row("assistant", { text: "wrong" }, f)),
	].join("\n");
	const events = qwenChildEvents(chunk, newParseState(), "one", actor, "/work");
	expect(events.filter((e) => e.kind === "text").map((e) => e.text)).toEqual([
		"request",
		"reply",
	]);
	expect(
		events.some((e) => e.kind === "tool_result" && e.text === "one message"),
	).toBe(true);
	expect(
		events.some((e) => e.kind === "thinking" && e.text === "visible thought"),
	).toBe(true);
	expect(JSON.stringify(events)).not.toMatch(
		/credential|private-signature|wrong/,
	);
});

test("Qwen recovers child addresses from native journal without bridge index", async () => {
	const h = await startDaemon();
	const svc = h.daemon.service;
	const previous = process.env.QWEN_RUNTIME_DIR;
	process.env.QWEN_RUNTIME_DIR = join(h.home, "qwen");
	const root = crypto.randomUUID();
	const cwd = await realpath(h.home);
	const parentId = `qwen:${root}`;
	const parent = agentRecord({
		id: parentId,
		harness: "qwen",
		cwd,
		sessionId: root,
		meta: { acp: "1", acpResume: "1" },
		status: "gone",
	});
	const dir = join(
		(await qwenProject(cwd, process.env)).directory,
		"subagents",
		root,
	);
	const bg = "task-a";
	const nested = "task-n";
	const fg = "task-b";
	try {
		await mkdir(dir, { recursive: true });
		async function fixture(id: string, meta: object = {}, record: object = {}) {
			const base = join(dir, `agent-${id}`);
			await writeFile(
				`${base}.meta.json`,
				JSON.stringify({
					agentId: id,
					agentType: "task",
					toolUseId: id.slice(5),
					parentAgentId: null,
					parentSessionId: root,
					description: "Twin",
					status: "completed",
					isBackgrounded: true,
					createdAt: "2026-11-30T00:00:00Z",
					lastUpdatedAt: "2026-11-30T00:01:00Z",
					...meta,
				}),
			);
			await writeFile(
				`${base}.jsonl`,
				`${JSON.stringify({ sessionId: root, cwd, agentId: id, isSidechain: true, uuid: crypto.randomUUID(), type: "user", message: { parts: [{ text: `private ${id}` }] }, ...record })}\n`,
			);
		}
		await fixture(bg);
		await fixture(fg, { isBackgrounded: false });
		await fixture(nested, { parentAgentId: bg, status: "running" });
		await fixture("task-orphan", { parentAgentId: "task-missing" });
		await fixture("task-loop", { parentAgentId: "task-loop" });
		await fixture("task-wrong", {}, { cwd: "/elsewhere" });
		await fixture("task-other", { parentSessionId: crypto.randomUUID() });
		await fixture("task-sibling", {}, { agentId: bg });
		await symlink(
			join(dir, `agent-${bg}.meta.json`),
			join(dir, "agent-task-link.meta.json"),
		);

		// More children than the list can hold. The newest ones must stay.
		const many = Array.from({ length: 250 }, (_, n) => `task-many${n}`);
		const newest = many.slice(-50);
		for (const id of many)
			await fixture(id, {
				lastUpdatedAt: newest.includes(id)
					? "2026-12-30T00:00:00Z"
					: "2026-11-01T00:00:00Z",
			});
		const kept = (await qwenManagedChildren.subagents!.list(parent)).map(
			(row) => row.sessionId,
		);
		expect(kept).toHaveLength(200);
		expect(newest.filter((id) => !kept.includes(id))).toEqual([]);
		for (const id of many)
			for (const end of ["meta.json", "jsonl"])
				await rm(join(dir, `agent-${id}.${end}`));

		new SessionHistory(svc.store, svc.machineId).remember(parent);
		const archived = await svc.subagents.list(parentId);
		expect(archived.items.map((r) => r.id).sort()).toEqual(
			[bg, fg, nested].map((i) => `${parentId}/sub:${hash(i)}`).sort(),
		);
		for (const r of archived.items)
			expect([r.archived, r.canStop, r.parentMessageRecipient]).toEqual([
				true,
				false,
				undefined,
			]);
		const id = `${parentId}/sub:${hash(bg)}`;
		expect((await svc.transcripts.page(id)).events.map((e) => e.text)).toEqual([
			`private ${bg}`,
		]);

		const client = await agentClient(
			registration({
				harness: "qwen",
				cwd,
				sessionId: root,
				meta: { acp: "1" },
			}),
		);
		try {
			await svc.subagents.refresh(parentId);
			const live = await svc.subagents.list(parentId, undefined, true);
			expect(live.items.find((r) => r.id === id)?.parentMessageRecipient).toBe(
				bg,
			);
			expect(
				live.items.find((r) => r.id.endsWith(hash(fg)))?.parentMessageRecipient,
			).toBeUndefined();
			expect(
				live.items.find((r) => r.id.endsWith(hash(nested)))?.parentSubId,
			).toBe(id);
			expect(
				await svc.subagents.acpChildForSession(
					svc.registry.get(parentId)!,
					nested,
				),
			).toBeUndefined();
			expect(parentMessageInstruction(parentId, hash(bg), bg)).toContain(
				'task_id "task-a"',
			);
			expect(parentMessageRecipient(parentId, hash(bg), fg)).toBeUndefined();

			const user = { kind: "human", login: "op", node: "test" } as const;
			await expect(
				svc.app.send(user, { ids: [id], body: "forward" }),
			).rejects.toMatchObject({ code: "subagent_unreachable" });
			const sent = await svc.app.send(user, {
				ids: [id],
				viaParent: true,
				body: "forward",
			});
			if (sent.dryRun) throw Error("expected delivery");
			expect(sent.receipts.map((r) => r.agentId)).toEqual([parentId]);
			expect(sent.message.body).toContain('task_id "task-a"');
			expect(sent.message.body.endsWith("\n\nforward")).toBeTrue();
		} finally {
			client.client.close();
		}
	} finally {
		restoreEnv("QWEN_RUNTIME_DIR", previous);
		await h.daemon.stop();
		h.cleanup();
	}
});
