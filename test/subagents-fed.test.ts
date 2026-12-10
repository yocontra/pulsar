import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	spyOn,
	test,
} from "bun:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { cleanSubagentList } from "../src/federation/subagents.ts";
import { hash, indexFile, logFile } from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import { acpTranscriptUpdate } from "../src/harnesses/acp-content.ts";
import { acpTranscriptPath } from "../src/harnesses/acp-transcript.ts";
import { claudeSessionDir } from "../src/harnesses/claude-subagents.ts";
import { driverFor } from "../src/harnesses/index.ts";
import type { FoundSubagent, HarnessDriver } from "../src/harnesses/types.ts";
import type {
	AgentRow,
	ChangesSummary,
	FileContent,
	FileDiff,
	FileTree,
	QueueList,
	SubagentList,
	SubagentRow,
} from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Agent, Message } from "../src/types.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import { g } from "./git-repo.ts";
import { registration, restoreEnv, until, withEnv } from "./helpers.ts";
import { agentRecord, writeClaudeSub } from "./subagent-fixtures.ts";
import {
	claudeAssistant,
	claudeToolResult,
	claudeToolUse,
	claudeUser,
	jsonl,
	piEntry,
	piSession,
} from "./transcript-builders.ts";

setDefaultTimeout(20_000);

const SESSION = "0000eeee-1111-4222-8333-444455556666";
const CWD = "/work/fed-subs";

const {
	OWNER,
	tailnet,
	originOf,
	startNode: startFedNode,
	stopAll,
	discoverAll,
	api,
	enrollOn,
} = createFedHarness("subagents-fed");
const root = mkdtempSync(join(tmpdir(), "pulsar-subagents-fed-"));
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

const startNode = (name: string) =>
	startFedNode(name, {
		service: () => ({ transcripts: { pollMs: 20 } }),
	});

const enc = encodeURIComponent;
let home: Node;
let viewer: Node;
let lead: Agent;
let address: string;

beforeAll(async () => {
	process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
	for (const n of ["home", "viewer", "phone"]) tailnet.add(n);
	home = await startNode("home");
	viewer = await startNode("viewer");
	lead = home.service.registry.upsert({
		harness: "claude",
		sessionId: SESSION,
		pid: null,
		cwd: CWD,
		project: "fed-subs",
		branch: "main",
		tags: [],
		name: "lead",
		meta: {},
		registered: false,
		status: "busy",
	});
	const dir = claudeSessionDir(CWD, SESSION)!;
	writeClaudeSub(dir, "f1", {
		agentType: "Explore",
		description: "Survey",
		toolUseId: "toolu_f1",
		finished: true,
	});
	writeClaudeSub(dir, "f2", {
		agentType: "Explore",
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
	test("counts ride on the remote agent's row", async () => {
		await until(
			() =>
				viewer.service.app.views.row(viewer.service.registry.find(address)!)
					.subagents?.total === 2,
			5000,
		);
		const r = await api<AgentRow>("viewer", `/agents/${enc(address)}`);
		expect(r.body.subagents).toEqual({ total: 2, running: 1, done: 1 });
	});

	test("the list comes from the home node, with pool addresses", async () => {
		const r = await api<SubagentList>(
			"viewer",
			`/agents/${enc(address)}/subagents`,
		);
		expect(r.status).toBe(200);
		expect(r.body.agentId).toBe(address);
		expect(r.body.items.map((i) => i.id).sort()).toEqual([
			`${address}/sub:f1`,
			`${address}/sub:f2`,
		]);
		const f2 = r.body.items.find((i) => i.id.endsWith("f2"))!;
		expect(f2).toMatchObject({
			parentId: address,
			cwd: CWD,
			parentSubId: `${address}/sub:f1`,
			messaging: { mode: "parent" },
		});
		const one = await api<SubagentRow>(
			"viewer",
			`/subagents/${enc(`${address}/sub:f1`)}`,
		);
		expect(one.body.name).toBe("Survey");
	});

	test("a remote link to an older Claude child survives the list cutoff", async () => {
		const dir = claudeSessionDir(CWD, SESSION)!;
		const key = "fa13";
		writeClaudeSub(
			dir,
			key,
			{
				description: "Earlier nested work",
				parentAgentId: "f1",
				finished: true,
			},
			{ mtime: Date.now() - 3 * 86400_000 },
		);
		await home.service.subagents.refresh(lead.id);
		const id = `${address}/sub:${key}`;
		expect(
			(
				await api<SubagentList>("viewer", `/agents/${enc(address)}/subagents`)
			).body.items.some((row) => row.id === id),
		).toBe(false);
		expect(
			(
				await api<SubagentList>(
					"viewer",
					`/agents/${enc(address)}/subagents?includeOlder=1`,
				)
			).body.items.some((row) => row.id === id),
		).toBe(true);
		const detail = await api<SubagentRow>("viewer", `/subagents/${enc(id)}`);
		expect(detail.status).toBe(200);
		expect(detail.body).toMatchObject({
			id,
			parentSubId: `${address}/sub:f1`,
			state: "done",
			hasTranscript: true,
		});
	});

	test("a qualified exact pi link opens an archived child omitted from the home list", () =>
		withEnv({ PI_CODING_AGENT_DIR: join(root, "pi-archive") }, async () => {
			const sid = crypto.randomUUID();
			const childId = crypto.randomUUID();
			const key = "abcd1234-1234-456";
			const dir = join(
				process.env.PI_CODING_AGENT_DIR!,
				"sessions",
				"--history--",
			);
			mkdirSync(dir, { recursive: true });
			const parentFile = join(dir, `native_${sid}.jsonl`);
			const childFile = join(dir, `native_${childId}.jsonl`);
			const old = Date.now() - 3 * 86400_000;
			writeFileSync(
				parentFile,
				jsonl(piSession(sid, { cwd: CWD }), {
					type: "custom",
					customType: "subagents:record",
					data: {
						id: key,
						type: "reviewer",
						status: "completed",
						startedAt: old,
						completedAt: old + 1,
						sessionFile: childFile,
					},
				}),
			);
			writeFileSync(
				childFile,
				jsonl(
					piSession(childId, { cwd: CWD, parentSession: parentFile }),
					piEntry("user", [{ type: "text", text: "Remote archived pi turn" }], {
						id: "private",
						timestamp: new Date(old).toISOString(),
					}),
				),
			);
			const parent = home.service.registry.upsert({
				harness: "pi",
				sessionId: null,
				pid: process.pid,
				cwd: CWD,
				project: "archived",
				branch: null,
				tags: [],
				name: "archived pi",
				meta: { resumeKey: `pi:${sid}` },
				registered: false,
				status: "idle",
			});
			const owner = `${home.service.machineId}/${parent.id}`;
			const id = `${owner}/sub:${key}`;
			await home.service.subagents.refresh(parent.id);
			await viewer.fed.discover();
			await until(() => Boolean(viewer.service.registry.find(owner)), 5000);
			expect(
				(await api<SubagentList>("viewer", `/agents/${enc(owner)}/subagents`))
					.body.items,
			).toEqual([]);
			const one = await api<SubagentRow>("viewer", `/subagents/${enc(id)}`);
			expect(one.status).toBe(200);
			expect(one.body).toMatchObject({ id, piResumeSessionId: childId });
			const page = await api<{ events: TranscriptEvent[] }>(
				"viewer",
				`/agents/${enc(id)}/transcript`,
			);
			expect(
				page.body.events.some((e) =>
					e.text.includes("Remote archived pi turn"),
				),
			).toBe(true);
		}));

	test("a remote subagent's transcript is read through its home node", async () => {
		const r = await api<{ events: TranscriptEvent[]; available: boolean }>(
			"viewer",
			`/agents/${enc(`${address}/sub:f1`)}/transcript`,
		);
		expect(r.status).toBe(200);
		expect(r.body.available).toBe(true);
		expect(r.body.events.map((e) => e.text)).toContain("done by f1");
		expect(
			(await api("viewer", `/agents/${enc(`${address}/sub:nope`)}/transcript`))
				.status,
		).toBe(404);
	});

	test("local and federated child changes use its recorded edits only, including in shared files", async () => {
		const cwd = mkdtempSync(join(root, "child-repo-"));
		g(cwd, "init", "-q");
		const sessionId = crypto.randomUUID();
		const parent = home.service.registry.upsert({
			harness: "claude",
			registered: false,
			status: "busy",
			pid: null,
			project: "fixture",
			branch: null,
			tags: [],
			meta: {},
			sessionId,
			cwd,
			name: "edits-lead",
		});
		const dir = claudeSessionDir(cwd, sessionId)!;
		const edit = (id: string, path: string, content: string, error = false) =>
			jsonl(
				claudeAssistant(
					[claudeToolUse("Write", { file_path: path, content }, id)],
					{
						uuid: `${id}call`,
					},
				),
				claudeUser(
					[
						claudeToolResult(
							id,
							error ? "Failed" : "File created successfully",
							error,
						),
					],
					{ uuid: `${id}result` },
				),
			);
		writeClaudeSub(
			dir,
			"ea",
			{ agentType: "worker", finished: true },
			{
				trailer:
					edit("a", "shared.ts", "selected-edit") +
					edit("bad", "failed.ts", "denied", true) +
					edit("outside", "../outside.ts", "outside"),
			},
		);
		writeClaudeSub(
			dir,
			"eb",
			{ agentType: "worker", finished: true },
			{
				trailer:
					edit("b", "shared.ts", "other-child") +
					edit("c", "sibling.ts", "sibling"),
			},
		);
		writeClaudeSub(dir, "ec", { agentType: "reader", finished: true });
		const olderLog = writeClaudeSub(
			dir,
			"ed",
			{ agentType: "worker", finished: true },
			{
				trailer:
					edit("old-write", "old.ts", "early selected child edit") +
					Array.from({ length: 1700 }, (_, i) =>
						jsonl(claudeUser("Later activity", { uuid: `old-${i}` })),
					).join(""),
			},
		);

		writeFileSync(join(cwd, "shared.ts"), "unrelated-worktree-bytes");
		const child = `${parent.id}/sub:ea`;
		for (const [node, prefix] of [
			["home", ""],
			["viewer", `${home.service.machineId}/`],
			["home", `${home.service.machineId}/`],
		] as const) {
			const url = `/agents/${enc(prefix + child)}/changes`;
			const summary = await api<ChangesSummary>(node, url);
			expect(summary.status).toBe(200);
			expect(summary.body).toMatchObject({
				recordedChild: child,
				agent: prefix + child,
				available: true,
				hasChanges: true,
				total: 1,
			});
			expect(summary.body.files.map((f) => f.path)).toEqual(["shared.ts"]);
			const diff = await api<FileDiff>(node, `${url}/file?path=shared.ts`);
			expect(diff.body.patch).toContain("+selected-edit");
			expect(diff.body.patch).not.toMatch(/other-child|unrelated-worktree/);
			expect((await api(node, `${url}/file?path=sibling.ts`)).status).toBe(404);
			expect(
				(
					await api<ChangesSummary>(
						node,
						`/agents/${enc(`${prefix + parent.id}/sub:ec`)}/changes`,
					)
				).body.hasChanges,
			).toBe(false);
			expect(
				(await api<ChangesSummary>(node, `${url}?mode=base`)).body.available,
			).toBe(false);
			const acting =
				node === "home" ? home.service.acting : viewer.service.acting;
			await expect(
				acting.options(
					{ kind: "human", login: OWNER, node: "phone" },
					"git.commit",
					{ agent: prefix + child },
					{},
				),
			).rejects.toMatchObject({ code: "unsupported" });
		}
		const historyId = `${parent.id}/sub:ed`;
		const olderUrl = `/agents/${enc(`${home.service.machineId}/${historyId}`)}/changes`;
		const newest = await api<ChangesSummary>("viewer", olderUrl);
		expect(newest.body).toMatchObject({
			files: [],
			changesHistoryIncomplete: true,
		});
		const cursor = newest.body.nextCursor!;
		expect(cursor).toBeTruthy();
		const older = await api<ChangesSummary>(
			"viewer",
			`${olderUrl}?cursor=${cursor}`,
		);
		expect(older.body.cursor).toBe(cursor);
		expect(older.body.nextCursor).toBeUndefined();
		expect(older.body.files.map((f) => f.path)).toEqual(["old.ts"]);
		const oldPatch = await api<FileDiff>(
			"viewer",
			`${olderUrl}/file?path=old.ts&cursor=${cursor}`,
		);
		expect(oldPatch.body.patch).toContain("+early selected child edit");
		expect(oldPatch.body.cursor).toBe(cursor);
		await expect(
			home.service.changes.summary(
				child,
				"worktree",
				undefined,
				"user",
				cursor,
			),
		).rejects.toMatchObject({ code: "bad_cursor" });
		appendFileSync(olderLog, jsonl(claudeUser("Updated", { uuid: "changed" })));
		await expect(
			home.service.changes.file(
				historyId,
				"worktree",
				"old.ts",
				undefined,
				cursor,
			),
		).rejects.toMatchObject({ code: "bad_cursor" });

		const watched = await new Promise<ChangesSummary>((resolve, reject) => {
			const timer = setTimeout(() => {
				off();
				reject(new Error("No federated child changes event"));
			}, 4000);
			const off = viewer.service.changes.watch(
				`${home.service.machineId}/${child}`,
				"worktree",
				(summary) => {
					clearTimeout(timer);
					off();
					resolve(summary);
				},
			);
		});
		expect(watched.recordedChild).toBe(child);
		expect(watched.files.map((f) => f.path)).toEqual(["shared.ts"]);
		const legacy = spyOn(home.service.changes, "summary").mockResolvedValue({
			...watched,
			recordedChild: undefined,
		});
		try {
			const result = await viewer.service.changes.summary(
				`${home.service.machineId}/${child}`,
				"worktree",
			);
			expect(result.available).toBe(false);
			expect(result.files).toEqual([]);
		} finally {
			legacy.mockRestore();
		}
		const other = spyOn(home.service.changes, "file").mockResolvedValue({
			path: "shared.ts",
			status: "modified",
			binary: false,
			tooLarge: false,
			patch: "+unrelated",
			key: "wrong",
			recordedChild: `${parent.id}/sub:eb`,
		});
		try {
			await expect(
				viewer.service.changes.file(
					`${home.service.machineId}/${child}`,
					"worktree",
					"shared.ts",
				),
			).rejects.toMatchObject({ code: "unsupported" });
		} finally {
			other.mockRestore();
		}
		const outside = await home.service.changes.summary(
			`${lead.id}/sub:f1`,
			"worktree",
		);
		expect(outside.available).toBe(false);
		expect(outside.files).toEqual([]);
	});

	test("ACP child images and PDFs use the exact child's protected URL on both machines", () =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const rootSession = "image-test-root";
			const rootLog = acpTranscriptPath("antigravity", rootSession);
			mkdirSync(dirname(rootLog), { recursive: true });
			writeFileSync(rootLog, "");
			const parent = home.service.registry.upsert({
				...registration({ harness: "antigravity", sessionId: rootSession }),
				registered: true,
				meta: { acp: "1" },
				status: "busy",
			});
			const children = new AcpChildren("antigravity", rootSession, () => {});
			const record = (event: Omit<TranscriptEvent, "ts">) =>
				appendFileSync(
					rootLog,
					`${JSON.stringify({ ...event, ts: Date.now() })}\n`,
				);
			const update = (session: string, event: SessionUpdate) =>
				children.update(session, event, record);
			const block = {
				type: "image",
				mimeType: "image/png",
				data: PNG_BASE64,
			} as const;
			const pdf = {
				type: "resource",
				resource: {
					uri: "file:///private/report.pdf",
					mimeType: "application/pdf",
					blob: Buffer.from(SAMPLE_PDF).toString("base64"),
				},
			} as const;
			for (const sessionId of ["draw", "sibling"]) {
				update(rootSession, {
					sessionUpdate: "subagent_update",
					sessionId,
					title: sessionId,
					state: { state: "running" },
				});
			}
			expect(
				update("stranger", {
					sessionUpdate: "agent_message_chunk",
					content: block,
				}),
			).toBe(false);
			for (const content of [
				{ type: "text", text: "Diagram" } as const,
				block,
				pdf,
				{ type: "text", text: "complete" } as const,
			])
				update("draw", {
					sessionUpdate: "agent_message_chunk",
					messageId: "drawing",
					content,
				});
			update("draw", {
				sessionUpdate: "session_message",
				messageId: "incoming",
				senderSessionId: rootSession,
				recipientSessionId: "draw",
				content: [block, pdf],
			});
			update("draw", {
				sessionUpdate: "session_message_chunk",
				messageId: "incoming",
				content: { type: "text", text: "progress" },
			});
			update("draw", {
				sessionUpdate: "session_message",
				messageId: "bad-peer",
				senderSessionId: "stranger",
				content: [block],
			});
			update("draw", {
				sessionUpdate: "user_message_chunk",
				content: { type: "image", mimeType: "image/svg+xml", data: PNG_BASE64 },
			});
			update(
				"draw",
				acpTranscriptUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "draw-map",
						title: "Draw map",
						status: "in_progress",
						content: [
							{ type: "content", content: block },
							{ type: "content", content: pdf },
						],
					},
					() => true,
				),
			);
			update("draw", {
				sessionUpdate: "tool_call_update",
				toolCallId: "draw-map",
				status: "completed",
			});
			update(rootSession, {
				sessionUpdate: "session_message",
				messageId: "root-peer-test",
				senderSessionId: "draw",
				content: [block],
			});
			update(rootSession, {
				sessionUpdate: "session_message",
				messageId: "root-peer-test",
				recipientSessionId: rootSession,
			});
			update(rootSession, {
				sessionUpdate: "session_message",
				messageId: "root-peer-test",
				recipientSessionId: "sibling",
				content: [{ type: "text", text: "Sibling-only message" }],
			});
			await children.flush();
			await home.service.subagents.refresh(parent.id);
			const { items } = await home.service.subagents.list(parent.id);
			const child = items.find((r) => r.name === "draw")!;
			const sibling = items.find((r) => r.name === "sibling")!;
			const childLog = (await home.service.subagents.transcript(
				home.service.subagents.agentFor(child.id)!,
			))!.source;
			if (childLog.kind !== "file")
				throw new Error("missing fixture child log");
			expect(readFileSync(childLog.path, "utf8")).not.toContain(PNG_BASE64);
			home.fed.feed.tick();
			await until(
				() =>
					!!viewer.service.registry.find(
						`${home.service.machineId}/${parent.id}`,
					),
			);
			for (const [node, prefix] of [
				["home", ""],
				["viewer", `${home.service.machineId}/`],
			] as const) {
				const target = prefix + child.id;
				const page = await api<{ events: TranscriptEvent[] }>(
					node,
					`/agents/${enc(target)}/transcript`,
				);
				expect(page.status).toBe(200);
				expect(JSON.stringify(page.body)).not.toMatch(
					new RegExp(`acpImages|${PNG_BASE64.slice(0, 20)}`),
				);
				expect(JSON.stringify(page.body)).not.toContain(pdf.resource.blob);
				expect(
					page.body.events.find(
						(e) => e.kind === "peer" && e.text === "progress",
					)?.images,
				).toHaveLength(1);
				const images = page.body.events.flatMap((e) => e.images ?? []);
				expect(images).toHaveLength(3);
				expect(
					page.body.events
						.filter((e) => e.role === "assistant" && e.images?.length)
						.map((e) => e.text),
				).toEqual([expect.stringMatching(/Diagram[\s\S]*complete/)]);
				expect(
					page.body.events.find((e) => e.kind === "tool_result")?.images,
				).toHaveLength(1);
				expect(
					page.body.events.some(
						(e) => e.text.includes("[image]") && !e.images?.length,
					),
				).toBe(true);
				const documents = page.body.events.flatMap((e) => e.documents ?? []);
				expect(documents).toHaveLength(3);
				for (const image of [...images, ...documents]) {
					expect(image.url).toBe(
						`/api/v1/agents/${enc(target)}/transcript/images/${enc(image.id)}`,
					);
					const get = (
						url: string,
						headers: Record<string, string> = { "X-Pulsar": "1" },
					) => tailnet.request("phone", node, url, { headers });
					expect((await get(image.url, {})).status).toBe(403);
					const file = await get(image.url);
					expect(file.status).toBe(200);
					expect(file.headers.get("content-type")).toBe(image.mediaType);
					expect(Buffer.from(await file.arrayBuffer()).toString("base64")).toBe(
						image.mediaType === "application/pdf"
							? pdf.resource.blob
							: PNG_BASE64,
					);
					for (const different of [parent.id, sibling.id])
						expect(
							(
								await get(
									image.url.replace(enc(target), enc(prefix + different)),
								)
							).status,
						).toBe(404);
				}
			}
			const rootPeer = (
				await home.service.transcripts.page(parent.id)
			).events.find((e) => e.kind === "peer")!;
			expect(rootPeer).toMatchObject({
				from: "draw",
				senderAddress: hash("draw"),
				relatedChildKey: hash("draw"),
			});
			const rootImage = rootPeer.images![0]!;
			update(rootSession, {
				sessionUpdate: "session_message",
				messageId: "root-peer-test",
				senderSessionId: null,
			});
			const cleared = (
				await home.service.transcripts.page(parent.id)
			).events.find((e) => e.kind === "peer")!;
			expect(cleared.from).toBeUndefined();
			expect(cleared.senderAddress).toBeUndefined();
			expect(cleared.relatedChildKey).toBeUndefined();
			expect(
				(
					await home.service.transcripts.image(parent.id, rootImage.id)
				).data.toString("base64"),
			).toBe(PNG_BASE64);
			const oldImage = (
				await home.service.transcripts.page(child.id)
			).events.find((e) => e.kind === "peer")!.images![0]!;
			const replacement = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
			update("draw", {
				sessionUpdate: "session_message",
				messageId: "incoming",
				content: [{ type: "image", mimeType: "image/gif", data: replacement }],
			});
			await children.flush();
			const newImage = (
				await home.service.transcripts.page(child.id)
			).events.find((e) => e.kind === "peer")!.images![0]!;
			expect(newImage.url).not.toBe(oldImage.url);
			expect(
				(
					await home.service.transcripts.image(child.id, newImage.id)
				).data.toString("base64"),
			).toBe(replacement);
		}));

	test("a message to a remote direct subagent reaches it through its home node", async () => {
		const oc = driverFor("opencode") as HarnessDriver;
		const sub = oc.subagents!;
		const realList = sub.list;
		const realDeliver = oc.push!.deliver;
		const delivered: Array<{ sessionId: string | null; text: string }> = [];
		const kid: FoundSubagent = {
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
		oc.push!.deliver = async (agent, text) => {
			delivered.push({ sessionId: agent.sessionId, text });
			return { ok: true, via: "opencode-api" };
		};
		try {
			const parent = home.service.registry.upsert({
				harness: "opencode",
				sessionId: "ses_parent",
				pid: null,
				cwd: "/work/oc",
				project: "oc",
				branch: null,
				tags: [],
				name: "oc-lead",
				meta: {},
				registered: false,
				status: "busy",
			});
			await home.service.subagents.refresh(parent.id);
			const parentAddress = `${home.service.machineId}/${parent.id}`;
			await until(
				() => Boolean(viewer.service.registry.find(parentAddress)),
				5000,
			);
			const id = `${parentAddress}/sub:ses_kid`;
			const duplicate = home.service.registry.upsert({
				...parent,
				sessionId: "ses_kid",
				name: "explore",
			});
			await until(() => Boolean(viewer.service.registry.find(id)), 5000);
			expect(
				viewer.service.registry.find(
					`${home.service.machineId}/${duplicate.id}`,
				),
			).toBeUndefined();
			const projection = () => viewer.service.subagents.get(id);
			home.service.registry.setNeedsYou(duplicate.id, {
				reason: "approval",
				detail: "Native permission",
			});
			await until(async () => (await projection()).needsYou === true);
			expect(home.service.subagents.counts(parent.id)).toMatchObject({
				running: 1,
				waiting: 1,
			});
			expect(home.service.registry.needsYou(parent.id)).toBeNull();
			expect(home.service.subagents.observations(parent.id)[0]?.needsYou).toBe(
				true,
			);
			home.service.registry.setNeedsYou(duplicate.id, null);
			await until(async () => !(await projection()).needsYou);
			expect(home.service.subagents.counts(parent.id)?.running).toBe(1);
			const sender = viewer.service.registry.operator();
			expect(
				viewer.service.registry
					.list("name=explore project=oc")
					.map((a) => a.id),
			).toEqual([id]);
			const peerSend = await viewer.service.mailbox.send(sender, {
				to: "select:name=explore project=oc",
				body: "peer selector fixture",
				priority: "normal",
				replyTo: null,
				expectReply: false,
			});
			expect(peerSend.receipts.map((r) => r.agentId)).toEqual([id]);
			await until(() => delivered.length === 1, 5000);
			const row = await api<SubagentRow>("viewer", `/subagents/${enc(id)}`);
			expect(row.body.messaging.mode).toBe("direct");
			expect(row.body.canSteer).toBe(true);
			const postJson = (path: string, body: unknown) =>
				tailnet.request("phone", "viewer", `/api/v1${path}`, {
					method: "POST",
					headers: { "X-Pulsar": "1", "content-type": "application/json" },
					body: JSON.stringify(body),
				});
			const quiet = await postJson("/send", {
				ids: [id],
				body: "private child queue",
				priority: "fyi",
			});
			expect(quiet.status).toBe(200);
			const quietId = ((await quiet.json()) as { message: { id: string } })
				.message.id;
			const queuePath = `/agents/${enc(id)}/queue`;
			await until(async () =>
				(await api<QueueList>("viewer", queuePath)).body.items.some(
					(item) => item.messageId === quietId,
				),
			);
			for (const [action, body] of [
				["edit", { body: "revised child queue" }],
				["withdraw", {}],
			] as const) {
				expect(
					(await postJson(`${queuePath}/${quietId}/${action}`, body)).status,
				).toBe(200);
			}
			expect(
				(await api<QueueList>("viewer", queuePath)).body.items.some(
					(item) => item.messageId === quietId,
				),
			).toBe(false);
			const res = await postJson("/send", { ids: [id], body: "look at src/" });
			expect(res.status).toBe(200);
			const sent = (await res.json()) as { message: { id: string } };
			await until(() => delivered.length === 2, 5000);
			expect(delivered.every((push) => push.sessionId === "ses_kid")).toBe(
				true,
			);
			await until(
				() =>
					viewer.store
						.receiptsFor(sent.message.id)
						.some((r) => r.agentId === id && r.state === "sent"),
				5000,
			);
		} finally {
			sub.list = realList;
			oc.push!.deliver = realDeliver;
		}
	});

	test("OMP child addresses support peer messages, signed commands and Stop on the child extension", () =>
		withEnv({ HOME: root }, async () => {
			const closing = new AbortController();
			const push: Message[] = [];
			let childBusy = true;
			let childStops = 0;
			let parentStops = 0;
			const childCommands: string[] = [];
			let parentCommands = 0;
			const parentCaller: Caller = {
				principal: { kind: "terminal" },
				closed: closing.signal,
				emit(event) {
					if (event === "interrupt") parentStops++;
					if (event === "control") parentCommands++;
				},
			};
			const childCaller: Caller = {
				principal: { kind: "terminal" },
				closed: closing.signal,
				emit(event, data) {
					if (event === "control") {
						const req = data as { requestId: string; line?: string };
						if (req.line) childCommands.push(req.line);
						queueMicrotask(() => {
							void home.service.handle(childCaller, "control_result", {
								requestId: req.requestId,
								result: "ok",
								commands: [
									{
										name: "model",
										source: "agent",
										argumentChoices: [{ value: "fixture/a", label: "Fixture" }],
									},
									{
										name: "skill:review",
										source: "skill",
										path: "/work/skills/review/SKILL.md",
									},
									{ name: "parent-terminal-only", source: "extension" },
								],
							});
						});
					}
					if (event === "interrupt") {
						childStops++;
						queueMicrotask(() => {
							void home.service.handle(childCaller, "interrupt_result", {
								requestId: (data as { requestId: string }).requestId,
								result: childBusy ? "interrupted" : "not-running",
							});
						});
					}
					if (event === "push")
						push.push((data as { message: Message }).message);
				},
			};
			try {
				const cwd = join(root, "omp-work");
				const parentLog = join(
					root,
					".omp",
					"agent",
					"sessions",
					"-omp-work",
					`2026-11-10T10-00-00-000Z_${SESSION}.jsonl`,
				);
				const childLog = join(
					parentLog.slice(0, -".jsonl".length),
					"Review.jsonl",
				);
				mkdirSync(dirname(childLog), { recursive: true });
				writeFileSync(parentLog, `{}\n${jsonl(piSession(SESSION, { cwd }))}`);
				writeFileSync(
					childLog,
					jsonl(piSession("child-uuid", { parentSession: parentLog })),
				);
				const reg = registration({
					harness: "omp",
					pid: process.pid,
					cwd,
					project: "omp-peer",
					resumeKey: `omp:${SESSION}`,
					sessionFile: parentLog,
					capabilities: ["stop"],
				});
				home.service.attach(parentCaller);
				home.service.setRole(parentCaller, "extension");
				const parent = home.service.registerAgent(parentCaller, reg);
				home.service.attach(childCaller);
				home.service.setRole(childCaller, "extension");
				const child = await home.service.registerOmpChild(childCaller, {
					...reg,
					capabilities: ["stop", "commands"],
					subagent: { file: childLog, key: "Review", sessionId: "child-uuid" },
				});
				const sender = viewer.service.registry.upsert({
					...registration({ name: "review-sender" }),
					meta: {},
					registered: true,
					status: "idle",
				});
				const remoteChild = `${home.service.machineId}/${child.id}`;
				await until(
					() =>
						Boolean(viewer.service.registry.find(remoteChild)) &&
						Boolean(
							home.service.registry.find(
								`${viewer.service.machineId}/${sender.id}`,
							),
						),
					5000,
				);
				expect(
					viewer.service.registry
						.remoteAgents()
						.some((a) => a.id === remoteChild),
				).toBe(false);
				expect(
					viewer.service.registry
						.resolvePool("name=Review project=omp-peer", sender)
						.map((a) => a.id),
				).toEqual([remoteChild]);
				const sent = await viewer.service.mailbox.send(sender, {
					to: `agent:${remoteChild}`,
					body: "fixture peer request",
					priority: "normal",
					replyTo: null,
					expectReply: true,
				});
				await until(() => push.length === 1, 5000);
				expect(push[0]).toMatchObject({
					id: sent.message.id,
					fromId: `${viewer.service.machineId}/${sender.id}`,
				});
				const reply = await home.service.mailbox.reply(
					child,
					sent.message.id,
					"fixture peer reply",
					"normal",
				);
				await until(
					() => Boolean(viewer.store.getMessage(reply.message.id)),
					5000,
				);
				expect(viewer.store.getMessage(reply.message.id)).toMatchObject({
					fromId: remoteChild,
					replyTo: sent.message.id,
				});
				const auth = await enrollOn(home);
				const operator = {
					kind: "human" as const,
					login: OWNER,
					node: "phone",
				};
				const catalog = await viewer.service.controls.commands(
					remoteChild,
					operator,
				);
				expect(catalog.runnable).toBe(true);
				expect(catalog.commands.map((c) => c.name)).toEqual([
					"model",
					"skill:review",
				]);
				expect(
					(await viewer.service.subagents.get(remoteChild, operator))
						.canCommands,
				).toBe(true);
				const signAct = async (
					op: "agents.command" | "queue.withdraw",
					params: Record<string, unknown>,
				) => {
					const opts = (await viewer.service.acting.options(
						operator,
						op,
						{ agent: remoteChild },
						params,
					)) as { challenge: string };
					return auth.assert(opts, { origin: originOf("viewer") });
				};
				for (const line of ["/model fixture/a", "/skill:review src"]) {
					const assertion = await signAct("agents.command", { line });
					expect(
						await viewer.service.acting.run(
							operator,
							"agents.command",
							{ agent: remoteChild },
							{ line },
							assertion,
						),
					).toMatchObject({ agentId: child.id, result: "ok" });
				}
				expect(childCommands).toEqual([
					"/model fixture/a",
					"/skill:review src",
				]);
				expect(parentCommands).toBe(0);
				const quiet = await home.service.mailbox.send(parent, {
					to: `agent:${child.id}`,
					body: "waiting for the child",
					priority: "fyi",
					replyTo: null,
					expectReply: false,
				});
				const messageId = quiet.message.id;
				await expect(
					viewer.service.queue.act(
						operator,
						remoteChild,
						messageId,
						"withdraw",
					),
				).rejects.toThrow();
				const cancelled = await viewer.service.queue.act(
					operator,
					remoteChild,
					messageId,
					"withdraw",
					{ assertion: await signAct("queue.withdraw", { messageId }) },
				);
				expect(cancelled.receipt?.state).toBe("withdrawn");
				expect(home.store.receipt(messageId, child.id)?.state).toBe(
					"withdrawn",
				);
				const signStop = async () => {
					const opts = (await viewer.service.stopOptions(
						operator,
						remoteChild,
					)) as { challenge: string };
					return auth.assert(opts, { origin: originOf("viewer") });
				};
				expect(
					(await viewer.service.subagents.get(remoteChild, operator)).canStop,
				).toBe(true);
				expect(
					await viewer.service.stopAgent(
						operator,
						remoteChild,
						await signStop(),
					),
				).toMatchObject({
					agentId: child.id,
					result: "interrupted",
					via: "extension",
				});
				const stop = spyOn(
					home.service.interrupts,
					"stop",
				).mockImplementationOnce(async (_principal, id) => ({
					agentId: id,
					result: "pending",
					via: "native-hook",
				}));
				try {
					expect(
						await viewer.service.stopAgent(
							operator,
							remoteChild,
							await signStop(),
						),
					).toEqual({
						agentId: child.id,
						result: "pending",
						via: "native-hook",
					});
				} finally {
					stop.mockRestore();
				}
				const pending = await signStop();
				childBusy = false;
				await home.service.handle(childCaller, "set_status", {
					status: "idle",
				});
				await home.service.subagents.refresh(parent.id);
				expect(
					await viewer.service.subagents.get(remoteChild, operator),
				).toMatchObject({ state: "idle", canStop: false });
				expect(
					await viewer.service.stopAgent(operator, remoteChild, pending),
				).toMatchObject({ agentId: child.id, result: "not-running" });
				expect(childStops).toBe(2);
				expect(parentStops).toBe(0);
			} finally {
				closing.abort();
			}
		}));

	test("a peer preserves complete absolute child paths and the older missing field", () => {
		const cwd = (value?: string | null) =>
			cleanSubagentList(
				{
					items: [
						{
							id: "pi:p/sub:k",
							...(value === undefined ? {} : { cwd: value }),
						},
					],
				},
				"peer",
				"pi:p",
			).items[0]!;
		for (const path of ["/tmp/work tree", "C:\\work\\project"])
			expect(cwd(path).cwd).toBe(path);
		for (const path of [null, "relative", "/a\x00b", "/a".repeat(2050)])
			expect(cwd(path).cwd).toBeNull();
		expect(cwd()).not.toHaveProperty("cwd");
	});

	test("a peer's list is checked: only that parent's subagents, bounded", () => {
		const list = cleanSubagentList(
			{
				items: [
					{
						id: "claude:x/sub:k1",
						name: "o\u202ek\u0007",
						model: "child\u202e-model",
						state: "running",
						kind: "task",
						color: "cyan",
					},
					{ id: "claude:other/sub:k2", name: "not this parent" },
					{ id: "claude:x/sub:a/b", name: "bad key" },
					{
						id: "claude:x/sub:k3",
						name: "x".repeat(500),
						state: "weird",
						kind: "?",
						color: "url(x)",
					},
					"junk",
				],
			},
			"m1",
			"claude:x",
		);
		expect(list.items.map((i) => i.id)).toEqual([
			"m1/claude:x/sub:k1",
			"m1/claude:x/sub:k3",
		]);
		expect(list.items[0]).toMatchObject({
			name: "ok",
			model: "child-model",
			color: "cyan",
		});
		expect(list.items[1]).toMatchObject({
			state: "done",
			kind: "task",
			color: null,
		});
		expect(list.items[1]!.model).toBeUndefined();
		expect(list.items[1]!.name.length).toBe(80);
		expect(list.running).toBe(1);
	});
});

test.each(["native", "managed"] as const)(
	"saved %s parent exposes its exact read-only children locally and across mesh",
	(mode) =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const native = mode === "native";
			const sessionId = crypto.randomUUID();
			const decoyId = crypto.randomUUID();
			const parentId = `claude:${sessionId}`;
			const otherId = `claude:${decoyId}`;
			const cwd = join(home.dir, sessionId, "parent");
			const childCwd = native ? cwd : join(home.dir, sessionId, "child");
			const siblingCwd = join(home.dir, decoyId, "child");
			for (const dir of new Set([cwd, childCwd, siblingCwd])) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "README.md"), dir);
				g(dir, "init", "-q");
			}
			symlinkSync(join(siblingCwd, "README.md"), join(childCwd, "outside.md"));
			writeFileSync(join(childCwd, ".env"), "PRIVATE=fixture");
			const nativeKey = "owned";
			const decoyKey = "other";
			const key = native ? nativeKey : hash(nativeKey);
			const foreignKey = native ? decoyKey : hash(decoyKey);
			const childId = `${parentId}/sub:${key}`;
			const falseId = `${parentId}/sub:${foreignKey}`;
			const history = new SessionHistory(home.store, home.name);
			const user = {
				kind: "human",
				login: OWNER,
				node: "phone",
				verified: true,
			} as const;
			for (const [id, session, child] of [
				[parentId, sessionId, nativeKey],
				[otherId, decoyId, decoyKey],
			] as const) {
				history.remember(
					agentRecord({
						id,
						sessionId: session,
						cwd,
						name: "Same title",
						status: "gone",
						meta: native ? {} : { acp: "1", acpResume: "1" },
					}),
				);
				if (native) {
					writeClaudeSub(claudeSessionDir(cwd, session)!, child, {
						finished: true,
						description: "Same title",
					});
				} else {
					const path = indexFile("claude", session);
					mkdirSync(dirname(path), { recursive: true });
					writeFileSync(
						path,
						JSON.stringify([
							{
								key: hash(child),
								sessionId: child,
								cwd: id === parentId ? childCwd : siblingCwd,
								name: "Same title",
								kind: "session",
								state: "running",
								startedAt: 123,
								updatedAt: 456,
							},
						]),
					);
					writeFileSync(
						logFile("claude", session, hash(child)),
						jsonl({
							id: `fixture-${child}`,
							role: "assistant",
							kind: "message",
							ts: 456,
							text: `task for ${child}`,
						}),
					);
				}
			}
			expect(home.service.registry.get(parentId)).toBeUndefined();
			expect(
				viewer.service.registry.find(`${home.service.machineId}/${parentId}`),
			).toBeUndefined();
			for (const [machine, prefix] of [
				["home", ""],
				["viewer", `${home.service.machineId}/`],
			]) {
				const files = `/agents/${enc(prefix + childId)}/files`;
				expect(
					(await api<FileContent>(machine!, `${files}/content?path=README.md`))
						.body,
				).toMatchObject({ available: true, text: childCwd });
				expect(
					(
						await api<{ items: { path: string }[] }>(
							machine!,
							`${files}?q=README`,
						)
					).body.items.map((item) => item.path),
				).toEqual(["README.md"]);
				const hidden = await api<FileContent>(
					machine!,
					`${files}/content?path=.env`,
				);
				expect(hidden.body.kind).toBe("sensitive");
				expect(hidden.body.text).toBeUndefined();
				const tree = await api<FileTree>(machine!, `${files}/tree`);
				expect(tree.body.available).toBeTrue();
				expect(tree.body.entries.map((e) => e.name)).toContain("README.md");
				expect(tree.body.entries.map((e) => e.name)).not.toContain(
					"outside.md",
				);
				for (const bad of ["outside.md", "../parent/README.md"])
					expect(
						(await api<FileContent>(machine!, `${files}/content?path=${bad}`))
							.body.available,
					).toBeFalse();
				expect(
					(
						await api<FileContent>(
							machine!,
							`/agents/${enc(prefix + parentId)}/files/content?path=README.md`,
						)
					).body.text,
				).toBe(cwd);
				const foreign = await api<FileContent>(
					machine!,
					`/agents/${enc(prefix + falseId)}/files/content?path=README.md`,
				);
				expect(foreign.body.available).not.toBe(true);
				expect(foreign.body.text).toBeUndefined();
				const page = await api<{
					available: boolean;
					events: TranscriptEvent[];
				}>(machine!, `/agents/${enc(prefix + childId)}/transcript`);
				expect(page.status).toBe(200);
				expect(page.body.available).toBe(true);
				expect(
					page.body.events.some((e) => e.text.includes("task for owned")),
				).toBe(true);
				expect(
					page.body.events.some((e) => e.text.includes("task for other")),
				).toBe(false);
				expect(
					(await api<AgentRow>(machine!, `/agents/${enc(prefix + parentId)}`))
						.body,
				).toMatchObject({
					archived: true,
					subagents: { total: 1, running: 0, done: 1 },
				});
				const row = await api<SubagentRow>(
					machine!,
					`/subagents/${enc(prefix + childId)}`,
				);
				expect(row.body).toMatchObject({
					id: prefix + childId,
					archived: true,
					state: "done",
					cwd: childCwd,
					canStop: false,
					hasTranscript: true,
				});
				expect(row.body.parentMessageRecipient).toBeUndefined();
				expect(
					(
						await api<SubagentList>(
							machine!,
							`/agents/${enc(prefix + parentId)}/subagents`,
						)
					).body,
				).toMatchObject({
					items: [{ id: prefix + childId }],
					total: 1,
					running: 0,
				});
				expect(
					(await api(machine!, `/subagents/${enc(prefix + falseId)}`)).status,
				).toBe(404);
			}
			await expect(
				viewer.fed.act(
					`${home.service.machineId}/${childId}`,
					{ op: "files.read", agent: childId, path: "README.md" },
					{ kind: "agent", agentId: otherId },
				),
			).rejects.toMatchObject({ code: "forbidden" });
			rmSync(childCwd, { recursive: true });
			for (const [machine, prefix] of [
				["home", ""],
				["viewer", `${home.service.machineId}/`],
			]) {
				expect(
					(
						await api<FileContent>(
							machine!,
							`/agents/${enc(prefix + childId)}/files/content?path=README.md`,
						)
					).body,
				).toMatchObject({ available: false, reason: "workspace_missing" });
			}
			expect(home.service.subagents.agentFor(childId)).toBeUndefined();
			expect(await home.service.subagents.row(childId)).toBeUndefined();
			expect(
				await home.service.subagents.resolveLocalTarget(childId),
			).toBeUndefined();
			await expect(
				viewer.service.app.send(user, {
					ids: [`${home.service.machineId}/${childId}`],
					viaParent: true,
					body: "must remain read only",
				}),
			).rejects.toMatchObject({ code: "gone" });
		}),
);
