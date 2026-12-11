import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { cleanSubagentList } from "../src/federation/subagents.ts";
import { hash } from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import { acpTranscriptPath } from "../src/harnesses/acp-transcript.ts";
import { claudeSessionDir } from "../src/harnesses/claude-subagents.ts";
import type { Caller } from "../src/service/caller.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Agent, Message } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { g } from "./git-repo.ts";
import { registration, restoreEnv, until, withEnv } from "./helpers.ts";
import { agentRecord, writeClaudeSub } from "./subagent-fixtures.ts";
import {
	acpChildRecord,
	claudeAssistant,
	claudeToolResult,
	claudeToolUse,
	claudeUser,
	jsonl,
	piSession,
	seedAcpChildren,
} from "./transcript-builders.ts";

setDefaultTimeout(20_000);
const SESSION = "0000eeee-1111-4222-8333-444455556666",
	CWD = "/work/fed-subs",
	enc = encodeURIComponent,
	{
		OWNER,
		tailnet,
		startNode: startFed,
		stopAll,
		discoverAll,
		api,
		relayedStop,
	} = createFedHarness("subagents-fed"),
	root = mkdtempSync(join(tmpdir(), "pulsar-subagents-fed-")),
	savedConfig = process.env.CLAUDE_CONFIG_DIR,
	startNode = (n: string) =>
		startFed(n, { service: () => ({ transcripts: { pollMs: 20 } }) }),
	// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
	get = (node: string, path: string) => api<any>(node, path),
	seed = (node: Node, over: Partial<Agent> & Record<string, unknown>) =>
		node.service.registry.upsert({
			harness: "claude",
			sessionId: null,
			pid: null,
			cwd: CWD,
			project: "fed-subs",
			branch: "main",
			tags: [],
			meta: {},
			registered: false,
			status: "busy",
			...over,
		});

let home: Node, viewer: Node, lead: Agent, address: string;

beforeAll(async () => {
	process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
	for (const n of ["home", "viewer", "phone"]) tailnet.add(n);
	home = await startNode("home");
	viewer = await startNode("viewer");
	lead = seed(home, { sessionId: SESSION, name: "lead" });
	const dir = claudeSessionDir(CWD, SESSION)!;
	writeClaudeSub(dir, "f1", {
		agentType: "Explore",
		description: "Survey",
		toolUseId: "toolu_f1",
		finished: true,
	});
	writeClaudeSub(dir, "f2", {
		description: "Nested",
		toolUseId: "toolu_f2",
		parentAgentId: "f1",
	});
	await home.service.subagents.refresh(lead.id);
	await discoverAll();
	address = `${home.service.machineId}/${lead.id}`;
	await until(() => Boolean(viewer.service.registry.find(address)), 5000);
});
afterAll(async () => {
	await stopAll();
	restoreEnv("CLAUDE_CONFIG_DIR", savedConfig);
	rmSync(root, { recursive: true, force: true });
});

describe("subagents across the pool", () => {
	test("counts, pool list, remote transcript & child change isolation", async () => {
		await until(
			() =>
				viewer.service.app.views.row(viewer.service.registry.find(address)!)
					.subagents?.total === 2,
			5000,
		);
		const subPath = `/agents/${enc(address)}/subagents`,
			list = await get("viewer", subPath);
		expect([
			(await get("viewer", `/agents/${enc(address)}`)).body.subagents,
			list.body.items.map((i: { id: string }) => i.id).sort(),
			list.body.items.find((i: { id: string }) => i.id.endsWith("f2"))
				.parentSubId,
			(
				await get("viewer", `/agents/${enc(`${address}/sub:f1`)}/transcript`)
			).body.events.some((e: TranscriptEvent) => e.text === "done by f1"),
		]).toEqual([
			{ total: 2, running: 1, done: 1 },
			[`${address}/sub:f1`, `${address}/sub:f2`],
			`${address}/sub:f1`,
			true,
		]);

		const cwd = mkdtempSync(join(root, "child-repo-"));
		g(cwd, "init", "-q");
		const sid = crypto.randomUUID(),
			parent = seed(home, {
				project: "fixture",
				branch: null,
				sessionId: sid,
				cwd,
				name: "edits-lead",
			}),
			dir = claudeSessionDir(cwd, sid)!,
			edit = (id: string, path: string, content: string) =>
				jsonl(
					claudeAssistant(
						[claudeToolUse("Write", { file_path: path, content }, id)],
						{ uuid: `${id}c` },
					),
					claudeUser([claudeToolResult(id, "OK", false)], { uuid: `${id}r` }),
				);
		writeClaudeSub(
			dir,
			"ea",
			{ finished: true },
			{
				trailer:
					edit("a", "shared.ts", "selected-edit") +
					edit("out", "../outside.ts", "out"),
			},
		);
		writeClaudeSub(
			dir,
			"eb",
			{ finished: true },
			{ trailer: edit("b", "shared.ts", "other-child") },
		);
		writeFileSync(join(cwd, "shared.ts"), "unrelated");

		const child = `${parent.id}/sub:ea`,
			mId = home.service.machineId,
			url = `/agents/${enc(`${mId}/${child}`)}/changes`;
		expect((await get("viewer", url)).body).toMatchObject({
			recordedChild: child,
			available: true,
			total: 1,
		});
		const patch = (await get("viewer", `${url}/file?path=shared.ts`)).body
			.patch as string;
		expect(patch).toContain("+selected-edit");
		expect(patch).not.toMatch(/other-child|unrelated/);
		await expect(
			viewer.service.acting.options(
				{ kind: "human", login: OWNER, node: "phone" },
				"git.commit",
				{ agent: `${mId}/${child}` },
				{},
			),
		).rejects.toMatchObject({ code: "unsupported" });
	});

	test("ACP child images use protected URLs", () =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const rs = "image-test-root",
				rLog = acpTranscriptPath("antigravity", rs);
			mkdirSync(dirname(rLog), { recursive: true });
			writeFileSync(rLog, "");
			const parent = home.service.registry.upsert({
					...registration({ harness: "antigravity", sessionId: rs }),
					registered: true,
					meta: { acp: "1" },
					status: "busy",
				}),
				children = new AcpChildren("antigravity", rs, () => {}),
				rec = (e: Omit<TranscriptEvent, "ts">) =>
					appendFileSync(rLog, `${JSON.stringify({ ...e, ts: Date.now() })}\n`),
				upd = (s: string, ev: SessionUpdate) => children.update(s, ev, rec),
				block = {
					type: "image",
					mimeType: "image/png",
					data: PNG_BASE64,
				} as const;
			upd(rs, {
				sessionUpdate: "subagent_update",
				sessionId: "draw",
				title: "draw",
				state: { state: "running" },
			});
			upd("draw", {
				sessionUpdate: "session_message",
				messageId: "incoming",
				senderSessionId: rs,
				recipientSessionId: "draw",
				content: [block],
			});
			await children.flush();
			await home.service.subagents.refresh(parent.id);
			const child = (await home.service.subagents.list(parent.id)).items[0]!;
			home.fed.feed.tick();
			await until(
				() =>
					!!viewer.service.registry.find(
						`${home.service.machineId}/${parent.id}`,
					),
			);

			const target = `${home.service.machineId}/${child.id}`,
				page = await get("viewer", `/agents/${enc(target)}/transcript`),
				img = (page.body.events as TranscriptEvent[]).flatMap(
					(e) => e.images ?? [],
				)[0]!;
			expect([
				page.status,
				JSON.stringify(page.body).includes(PNG_BASE64.slice(0, 20)),
				(await tailnet.request("phone", "viewer", img.url, { headers: {} }))
					.status,
			]).toEqual([200, false, 403]);
			const file = await tailnet.request("phone", "viewer", img.url, {
				headers: { "X-Pulsar": "1" },
			});
			expect([file.status, file.headers.get("content-type")]).toEqual([
				200,
				img.mediaType,
			]);
		}));

	test("OMP child pool messaging & stop across mesh", () =>
		withEnv({ HOME: root }, async () => {
			const closing = new AbortController(),
				push: Message[] = [];
			let stops = 0;
			const mk = (emit: Caller["emit"]): Caller => {
					const c: Caller = {
						principal: { kind: "terminal" },
						closed: closing.signal,
						emit,
					};
					home.service.attach(c);
					home.service.setRole(c, "extension");
					return c;
				},
				pCaller = mk(() => {}),
				cCaller: Caller = mk((event, data) => {
					if (event === "interrupt") {
						stops++;
						queueMicrotask(
							() =>
								void home.service.handle(cCaller, "interrupt_result", {
									requestId: (data as { requestId: string }).requestId,
									result: "interrupted",
								}),
						);
					} else if (event === "push")
						push.push((data as { message: Message }).message);
				});
			try {
				const cwd = join(root, "omp-work"),
					pLog = join(
						root,
						".omp/agent/sessions/-omp-work",
						`2026-11-10T10-00-00-000Z_${SESSION}.jsonl`,
					),
					cLog = join(pLog.slice(0, -6), "Review.jsonl");
				mkdirSync(dirname(cLog), { recursive: true });
				writeFileSync(pLog, `{}\n${jsonl(piSession(SESSION, { cwd }))}`);
				writeFileSync(
					cLog,
					jsonl(piSession("child-uuid", { parentSession: pLog })),
				);
				const reg = registration({
					harness: "omp",
					pid: process.pid,
					cwd,
					project: "omp-peer",
					resumeKey: `omp:${SESSION}`,
					sessionFile: pLog,
					capabilities: ["stop"],
				});
				home.service.registerAgent(pCaller, reg);
				const child = await home.service.registerOmpChild(cCaller, {
						...reg,
						subagent: { file: cLog, key: "Review", sessionId: "child-uuid" },
					}),
					sender = viewer.service.registry.upsert({
						...registration({ name: "rev-sender" }),
						meta: {},
						registered: true,
						status: "idle",
					}),
					rc = `${home.service.machineId}/${child.id}`;
				await until(
					() =>
						Boolean(viewer.service.registry.find(rc)) &&
						Boolean(
							home.service.registry.find(
								`${viewer.service.machineId}/${sender.id}`,
							),
						),
					5000,
				);
				await viewer.service.mailbox.send(sender, {
					to: `agent:${rc}`,
					body: "req",
					priority: "normal",
					replyTo: null,
					expectReply: true,
				});
				await until(() => push.length === 1, 5000);
				expect(await relayedStop(viewer, home, rc)).toMatchObject({
					agentId: child.id,
					result: "interrupted",
					via: "extension",
				});
				expect(stops).toBe(1);
			} finally {
				closing.abort();
			}
		}));

	test("peer list sanitization & saved read-only children", async () => {
		const cleaned = cleanSubagentList(
			{
				items: [
					{
						id: "claude:x/sub:k1",
						name: "o\u202ek\u0007",
						model: "child\u202e-m",
						state: "running",
						cwd: "/tmp/w",
					},
					{ id: "claude:other/sub:k2", name: "foreign" },
				],
			},
			"m1",
			"claude:x",
		);
		expect([
			cleaned.items.map((i) => i.id),
			cleaned.items[0]?.name,
			cleaned.items[0]?.model,
			cleaned.running,
		]).toEqual([["m1/claude:x/sub:k1"], "ok", "child-m", 1]);

		await withEnv({ PULSAR_HOME: home.dir }, async () => {
			const sid = crypto.randomUUID(),
				parentId = `claude:${sid}`,
				otherId = `claude:${crypto.randomUUID()}`,
				childCwd = join(home.dir, sid, "child"),
				history = new SessionHistory(home.store, home.name),
				childId = `${parentId}/sub:${hash("owned")}`;
			mkdirSync(childCwd, { recursive: true });
			writeFileSync(join(childCwd, "README.md"), childCwd);
			writeFileSync(join(childCwd, ".env"), "PRIVATE=1");
			history.remember(
				agentRecord({
					id: parentId,
					sessionId: sid,
					cwd: join(home.dir, sid, "parent"),
					name: "Same",
					status: "gone",
					meta: { acp: "1", acpResume: "1" },
				}),
			);
			seedAcpChildren(
				"claude",
				sid,
				[
					acpChildRecord("owned", {
						cwd: childCwd,
						name: "Same",
						state: "running",
						startedAt: 123,
						updatedAt: 456,
					}),
				],
				{
					[hash("owned")]: jsonl({
						id: "f-owned",
						role: "assistant",
						kind: "message",
						ts: 456,
						text: "task for owned",
					}),
				},
			);
			const pfx = `${home.service.machineId}/`,
				files = `/agents/${enc(pfx + childId)}/files`;
			expect([
				(await get("viewer", `${files}/content?path=README.md`)).body.text,
				(await get("viewer", `${files}/content?path=.env`)).body.kind,
				(await get("viewer", `/subagents/${enc(pfx + childId)}`)).body.archived,
			]).toEqual([childCwd, "sensitive", true]);
			await expect(
				viewer.fed.act(
					`${home.service.machineId}/${childId}`,
					{ op: "files.read", agent: childId, path: "README.md" },
					{ kind: "agent", agentId: otherId },
				),
			).rejects.toMatchObject({ code: "forbidden" });
		});
	});
});
