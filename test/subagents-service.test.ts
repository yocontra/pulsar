import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { claudeSessionDir } from "../src/harnesses/claude-subagents.ts";
import { driverFor } from "../src/harnesses/index.ts";
import type { FoundSubagent, HarnessDriver } from "../src/harnesses/types.ts";
import type {
	AgentsPage,
	SubagentList,
	SubagentRow,
	TreeNode,
} from "../src/http/wire.ts";
import type { PulsarService } from "../src/service/index.ts";
import { DONE_KEEP_MS } from "../src/service/subagents.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { restoreEnv } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";
import { writeClaudeSub } from "./subagent-fixtures.ts";

const SESSION = "0000cccc-1111-4222-8333-444455556666",
	CWD = "/work/subs",
	savedConfig = process.env.CLAUDE_CONFIG_DIR;
let rig: Awaited<ReturnType<typeof createHttpRig>>,
	service: PulsarService,
	lead: Agent,
	sessionDir: string;
const enc = encodeURIComponent,
	getJson = <T>(path: string) => rig.json<T>(path),
	postJson = <T = unknown>(path: string, body: unknown) =>
		rig.post<T>(path, body);

beforeAll(async () => {
	rig = await createHttpRig({
		prefix: "subagents-svc",
		tempDir: true,
		service: (d) => {
			process.env.CLAUDE_CONFIG_DIR = join(d!, "claude");
			return { transcripts: { pollMs: 20 } };
		},
		http: { hub: { coalesceMs: 30 } },
	});
	service = rig.service;
	service.start();
	lead = rig.seedAgent({
		harness: "claude",
		sessionId: SESSION,
		cwd: CWD,
		project: "subs",
		tags: ["project:subs"],
		name: "lead",
		status: "busy",
	});
	sessionDir = claudeSessionDir(CWD, SESSION)!;
	const now = Date.now();
	writeClaudeSub(
		sessionDir,
		"a1",
		{
			agentType: "Explore",
			description: "Map the code",
			toolUseId: "toolu_a1",
			finished: true,
		},
		{ mtime: now - 30_000 },
	);
	writeClaudeSub(
		sessionDir,
		"a2",
		{
			agentType: "general-purpose",
			description: "Write tests",
			toolUseId: "toolu_a2",
		},
		{ mtime: now },
	);
});
afterAll(async () => {
	await rig.close();
	restoreEnv("CLAUDE_CONFIG_DIR", savedConfig);
});

describe("subagent service", () => {
	test("/agents exclusion, listing & sweep throttling", async () => {
		await service.subagents.refresh(lead.id);
		expect([
			service.subagents.counts(lead.id),
			(await getJson<AgentsPage>("/api/v1/agents")).body.items.map((a) => a.id),
			service.registry
				.resolvePool("*", lead)
				.some((a) => a.id.includes("/sub:")),
			(await getJson<{ items: TreeNode[] }>("/api/v1/tree")).body.items[0]
				?.rollup?.agents,
			(await rig.api(`/api/v1/agents/${enc(`${lead.id}/sub:a1`)}`)).status,
			(
				await postJson<{ receipts: Array<{ agentId: string }> }>(
					"/api/v1/send",
					{ to: "select:*", body: "hi" },
				)
			).body.receipts.map((r) => r.agentId),
		]).toEqual([
			{ total: 2, running: 1, done: 1 },
			[lead.id],
			false,
			1,
			404,
			[lead.id],
		]);

		const list = (
			await getJson<SubagentList>(`/api/v1/agents/${enc(lead.id)}/subagents`)
		).body;
		expect(list.items.find((i) => i.id === `${lead.id}/sub:a1`)).toMatchObject({
			parentId: lead.id,
			name: "Map the code",
			state: "done",
			hasTranscript: true,
			messaging: { mode: "parent" },
		});
		expect(
			(
				await getJson<{ events: TranscriptEvent[] }>(
					`/api/v1/agents/${enc(`${lead.id}/sub:a1`)}/transcript`,
				)
			).body.events.map((e) => e.text),
		).toContain("done by a1");

		const claudeList = driverFor("claude")!.subagents!,
			real = claudeList.list;
		let calls = 0;
		claudeList.list = (a) => {
			calls++;
			return real(a);
		};
		try {
			writeClaudeSub(sessionDir, "a2", {
				agentType: "general-purpose",
				description: "Write tests",
				toolUseId: "toolu_a2",
				finished: true,
			});
			await service.subagents.refresh(lead.id);
			await service.subagents.sweep();
			calls = 0;
			await service.subagents.sweep();
			expect(calls).toBe(0);
			writeClaudeSub(sessionDir, "a3", {
				agentType: "Plan",
				description: "Plan",
				toolUseId: "toolu_a3",
			});
			const t = (Date.now() + 3000) / 1000;
			utimesSync(join(sessionDir, "subagents"), t, t);
			await service.subagents.sweep();
			expect([calls, service.subagents.counts(lead.id)]).toEqual([
				1,
				{ total: 3, running: 1, done: 2 },
			]);
		} finally {
			claudeList.list = real;
		}
	});

	test("DONE_KEEP_MS cutoff, viaParent & opencode direct/stale", async () => {
		const now = Date.now(),
			SESSION2 = "0000dddd-1111-4222-8333-444455556666",
			lead2 = rig.seedAgent({
				harness: "claude",
				sessionId: SESSION2,
				cwd: CWD,
				project: "subs",
				name: "lead2",
				status: "busy",
			}),
			dir2 = claudeSessionDir(CWD, SESSION2)!;
		writeClaudeSub(
			dir2,
			"old1",
			{ agentType: "Explore", description: "Long ago", finished: true },
			{ mtime: now - DONE_KEEP_MS - 86_400_000 },
		);
		writeClaudeSub(
			dir2,
			"new1",
			{ agentType: "Explore", description: "Recent", finished: true },
			{ mtime: now - 3600_000 },
		);
		await service.subagents.refresh(lead2.id);
		expect([
			service.subagents.counts(lead2.id),
			(
				await getJson<SubagentRow>(
					`/api/v1/subagents/${enc(`${lead2.id}/sub:old1`)}`,
				)
			).body,
		]).toMatchObject([
			{ total: 1, running: 0, done: 1 },
			{ name: "Long ago", state: "done" },
		]);

		expect(
			(
				await postJson("/api/v1/send", {
					ids: [`${lead.id}/sub:a1`],
					body: "status?",
				})
			).status,
		).toBe(409);
		const via = await postJson<{
			message: { body: string };
			receipts: Array<{ agentId: string }>;
		}>("/api/v1/send", {
			ids: [`${lead.id}/sub:a1`],
			body: "status?",
			viaParent: true,
		});
		expect([
			via.status,
			via.body.receipts.map((r) => r.agentId),
			via.body.message.body,
		]).toEqual([
			200,
			[lead.id],
			'For your subagent "Map the code" (a1): status?',
		]);

		const oc = driverFor("opencode") as HarnessDriver,
			sub = oc.subagents!,
			realList = sub.list,
			realDeliver = oc.push!.deliver,
			realNow = service.subagents.now,
			kid: FoundSubagent = {
				key: "ses_kid",
				name: "explore",
				kind: "session",
				agentType: "explore",
				description: null,
				state: "running",
				startedAt: 1,
				updatedAt: 2,
				finishedAt: null,
				callId: null,
				parentKey: null,
				sessionId: "ses_kid",
				file: null,
			};
		sub.list = async () => [kid];
		oc.push!.deliver = async () => ({ ok: true, via: "opencode-api" });
		try {
			const ocParent = rig.seedAgent({
					harness: "opencode",
					sessionId: "ses_parent",
					cwd: "/work/oc",
					project: "oc",
					name: "oc-lead",
					status: "busy",
				}),
				id = `${ocParent.id}/sub:ses_kid`,
				standalone = rig.seedAgent({
					...ocParent,
					sessionId: "ses_kid",
					name: "explore",
				}),
				sender = service.registry.operator(),
				send = (to: string) =>
					service.mailbox.send(sender, {
						to: to.includes("=") ? `select:${to}` : `agent:${to}`,
						body: "native fixture",
						priority: "normal",
						replyTo: null,
						expectReply: false,
					});
			for (const target of [id, "name=explore project=oc"])
				expect((await send(target)).receipts).toMatchObject([
					{ agentId: id, state: "sent" },
				]);
			expect(service.registry.live().map((a) => a.id)).not.toContain(
				standalone.id,
			);

			await service.subagents.refresh(ocParent.id);
			const stale = service.registry.find(id)!;
			sub.list = async () => [{ ...kid, state: "done" }];
			service.subagents.now = () => realNow() + 3_000;
			expect(
				(
					await service.mailbox.send(
						sender,
						{
							to: `agent:${id}`,
							body: "stale",
							priority: "normal",
							replyTo: null,
							expectReply: false,
						},
						[stale],
					)
				).receipts,
			).toMatchObject([{ agentId: id, state: "refused" }]);
		} finally {
			sub.list = realList;
			oc.push!.deliver = realDeliver;
			service.subagents.now = realNow;
		}
	});
});
