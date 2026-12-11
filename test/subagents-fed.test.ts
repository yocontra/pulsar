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
import type { ChangesSummary } from "../src/http/wire.ts";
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
const enc = encodeURIComponent;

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
	startFedNode(name, { service: () => ({ transcripts: { pollMs: 20 } }) });
// biome-ignore lint/suspicious/noExplicitAny: test JSON responses
const get = (node: string, path: string) => api<any>(node, path);

function seed(node: Node, over: Partial<Agent> & Record<string, unknown>) {
	return node.service.registry.upsert({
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
}

let home: Node;
let viewer: Node;
let lead: Agent;
let address: string;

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
	test("counts, pool list, detail, cutoff & remote transcript read", async () => {
		await until(
			() =>
				viewer.service.app.views.row(viewer.service.registry.find(address)!)
					.subagents?.total === 2,
			5000,
		);
		expect(
			(await get("viewer", `/agents/${enc(address)}`)).body.subagents,
		).toEqual({
			total: 2,
			running: 1,
			done: 1,
		});

		const list = await get("viewer", `/agents/${enc(address)}/subagents`);
		expect(list.status).toBe(200);
		expect(list.body.agentId).toBe(address);
		expect(list.body.items.map((i: { id: string }) => i.id).sort()).toEqual([
			`${address}/sub:f1`,
			`${address}/sub:f2`,
		]);
		expect(
			list.body.items.find((i: { id: string }) => i.id.endsWith("f2")),
		).toMatchObject({
			parentId: address,
			cwd: CWD,
			parentSubId: `${address}/sub:f1`,
			messaging: { mode: "parent" },
		});
		expect(
			(await get("viewer", `/subagents/${enc(`${address}/sub:f1`)}`)).body.name,
		).toBe("Survey");

		const dir = claudeSessionDir(CWD, SESSION)!;
		writeClaudeSub(
			dir,
			"fa13",
			{
				description: "Earlier nested work",
				parentAgentId: "f1",
				finished: true,
			},
			{ mtime: Date.now() - 3 * 86400_000 },
		);
		await home.service.subagents.refresh(lead.id);
		const oldId = `${address}/sub:fa13`;
		expect(
			(
				await get("viewer", `/agents/${enc(address)}/subagents`)
			).body.items.some((r: { id: string }) => r.id === oldId),
		).toBe(false);
		expect(
			(
				await get("viewer", `/agents/${enc(address)}/subagents?includeOlder=1`)
			).body.items.some((r: { id: string }) => r.id === oldId),
		).toBe(true);
		expect(await get("viewer", `/subagents/${enc(oldId)}`)).toMatchObject({
			status: 200,
			body: {
				id: oldId,
				parentSubId: `${address}/sub:f1`,
				state: "done",
				hasTranscript: true,
			},
		});

		const tx = await get(
			"viewer",
			`/agents/${enc(`${address}/sub:f1`)}/transcript`,
		);
		expect(tx.status).toBe(200);
		expect(tx.body.available).toBe(true);
		expect(tx.body.events.map((e: TranscriptEvent) => e.text)).toContain(
			"done by f1",
		);
		expect(
			(await get("viewer", `/agents/${enc(`${address}/sub:nope`)}/transcript`))
				.status,
		).toBe(404);
	});

	test("a qualified exact pi link opens an archived child omitted from the home list", () =>
		withEnv({ PI_CODING_AGENT_DIR: join(root, "pi-archive") }, async () => {
			const sid = crypto.randomUUID(),
				childId = crypto.randomUUID(),
				key = "abcd1234-1234-456";
			const dir = join(
				process.env.PI_CODING_AGENT_DIR!,
				"sessions",
				"--history--",
			);
			mkdirSync(dir, { recursive: true });
			const parentFile = join(dir, `native_${sid}.jsonl`),
				childFile = join(dir, `native_${childId}.jsonl`);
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
			const parent = seed(home, {
				harness: "pi",
				pid: process.pid,
				project: "archived",
				branch: null,
				name: "archived pi",
				meta: { resumeKey: `pi:${sid}` },
				status: "idle",
			});
			const owner = `${home.service.machineId}/${parent.id}`,
				id = `${owner}/sub:${key}`;
			await home.service.subagents.refresh(parent.id);
			await viewer.fed.discover();
			await until(() => Boolean(viewer.service.registry.find(owner)), 5000);
			expect(
				(await get("viewer", `/agents/${enc(owner)}/subagents`)).body.items,
			).toEqual([]);
			expect(await get("viewer", `/subagents/${enc(id)}`)).toMatchObject({
				status: 200,
				body: { id, piResumeSessionId: childId },
			});
			const page = await get("viewer", `/agents/${enc(id)}/transcript`);
			expect(
				page.body.events.some((e: TranscriptEvent) =>
					e.text.includes("Remote archived pi turn"),
				),
			).toBe(true);
		}));

	test("local and federated child changes use its recorded edits only, including in shared files", async () => {
		const cwd = mkdtempSync(join(root, "child-repo-"));
		g(cwd, "init", "-q");
		const sessionId = crypto.randomUUID();
		const parent = seed(home, {
			project: "fixture",
			branch: null,
			sessionId,
			cwd,
			name: "edits-lead",
		});
		const dir = claudeSessionDir(cwd, sessionId)!;
		const edit = (id: string, path: string, content: string, error = false) =>
			jsonl(
				claudeAssistant(
					[claudeToolUse("Write", { file_path: path, content }, id)],
					{ uuid: `${id}call` },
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

		const child = `${parent.id}/sub:ea`,
			mId = home.service.machineId;
		for (const [node, prefix] of [
			["home", ""],
			["viewer", `${mId}/`],
			["home", `${mId}/`],
		] as const) {
			const url = `/agents/${enc(prefix + child)}/changes`;
			const summary = await get(node, url);
			expect(summary.status).toBe(200);
			expect(summary.body).toMatchObject({
				recordedChild: child,
				agent: prefix + child,
				available: true,
				hasChanges: true,
				total: 1,
			});
			expect(summary.body.files.map((f: { path: string }) => f.path)).toEqual([
				"shared.ts",
			]);
			const diff = await get(node, `${url}/file?path=shared.ts`);
			expect(diff.body.patch).toContain("+selected-edit");
			expect(diff.body.patch).not.toMatch(/other-child|unrelated-worktree/);
			expect((await get(node, `${url}/file?path=sibling.ts`)).status).toBe(404);
			expect(
				(
					await get(
						node,
						`/agents/${enc(`${prefix + parent.id}/sub:ec`)}/changes`,
					)
				).body.hasChanges,
			).toBe(false);
			expect((await get(node, `${url}?mode=base`)).body.available).toBe(false);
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

		const historyId = `${parent.id}/sub:ed`,
			olderUrl = `/agents/${enc(`${mId}/${historyId}`)}/changes`;
		const newest = await get("viewer", olderUrl);
		expect(newest.body).toMatchObject({
			files: [],
			changesHistoryIncomplete: true,
		});
		const cursor = newest.body.nextCursor as string;
		const older = await get("viewer", `${olderUrl}?cursor=${cursor}`);
		expect(older.body.cursor).toBe(cursor);
		expect(older.body.nextCursor).toBeUndefined();
		expect(older.body.files.map((f: { path: string }) => f.path)).toEqual([
			"old.ts",
		]);
		const oldPatch = await get(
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
				`${mId}/${child}`,
				"worktree",
				(s) => {
					clearTimeout(timer);
					off();
					resolve(s);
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
			const res = await viewer.service.changes.summary(
				`${mId}/${child}`,
				"worktree",
			);
			expect([res.available, res.files]).toEqual([false, []]);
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
				viewer.service.changes.file(`${mId}/${child}`, "worktree", "shared.ts"),
			).rejects.toMatchObject({ code: "unsupported" });
		} finally {
			other.mockRestore();
		}
		expect(
			await home.service.changes.summary(`${lead.id}/sub:f1`, "worktree"),
		).toMatchObject({ available: false, files: [] });
	});

	test("ACP child images and PDFs use the exact child's protected URL on both machines", () =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const rootSession = "image-test-root",
				rootLog = acpTranscriptPath("antigravity", rootSession);
			mkdirSync(dirname(rootLog), { recursive: true });
			writeFileSync(rootLog, "");
			const parent = home.service.registry.upsert({
				...registration({ harness: "antigravity", sessionId: rootSession }),
				registered: true,
				meta: { acp: "1" },
				status: "busy",
			});
			const children = new AcpChildren("antigravity", rootSession, () => {});
			const record = (e: Omit<TranscriptEvent, "ts">) =>
				appendFileSync(
					rootLog,
					`${JSON.stringify({ ...e, ts: Date.now() })}\n`,
				);
			const update = (session: string, ev: SessionUpdate) =>
				children.update(session, ev, record);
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

			for (const sessionId of ["draw", "sibling"])
				update(rootSession, {
					sessionUpdate: "subagent_update",
					sessionId,
					title: sessionId,
					state: { state: "running" },
				});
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
			const child = items.find((r) => r.name === "draw")!,
				sibling = items.find((r) => r.name === "sibling")!;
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
				const page = await get(node, `/agents/${enc(target)}/transcript`);
				expect(page.status).toBe(200);
				const serialized = JSON.stringify(page.body);
				expect(serialized).not.toMatch(
					new RegExp(`acpImages|${PNG_BASE64.slice(0, 20)}`),
				);
				expect(serialized).not.toContain(pdf.resource.blob);
				const events = page.body.events as TranscriptEvent[];
				expect(
					events.find((e) => e.kind === "peer" && e.text === "progress")
						?.images,
				).toHaveLength(1);
				const images = events.flatMap((e) => e.images ?? []);
				const docs = events.flatMap((e) => e.documents ?? []);
				expect([images.length, docs.length]).toEqual([3, 3]);
				expect(
					events
						.filter((e) => e.role === "assistant" && e.images?.length)
						.map((e) => e.text),
				).toEqual([expect.stringMatching(/Diagram[\s\S]*complete/)]);
				expect(
					events.find((e) => e.kind === "tool_result")?.images,
				).toHaveLength(1);
				expect(
					events.some((e) => e.text.includes("[image]") && !e.images?.length),
				).toBe(true);
				for (const item of [...images, ...docs]) {
					expect(item.url).toBe(
						`/api/v1/agents/${enc(target)}/transcript/images/${enc(item.id)}`,
					);
					const fetchImg = (
						u: string,
						headers: Record<string, string> = { "X-Pulsar": "1" },
					) => tailnet.request("phone", node, u, { headers });
					expect((await fetchImg(item.url, {})).status).toBe(403);
					const file = await fetchImg(item.url);
					expect([file.status, file.headers.get("content-type")]).toEqual([
						200,
						item.mediaType,
					]);
					expect(Buffer.from(await file.arrayBuffer()).toString("base64")).toBe(
						item.mediaType === "application/pdf"
							? pdf.resource.blob
							: PNG_BASE64,
					);
					for (const other of [parent.id, sibling.id])
						expect(
							(
								await fetchImg(
									item.url.replace(enc(target), enc(prefix + other)),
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
			const rootImg = rootPeer.images![0]!;
			update(rootSession, {
				sessionUpdate: "session_message",
				messageId: "root-peer-test",
				senderSessionId: null,
			});
			const cleared = (
				await home.service.transcripts.page(parent.id)
			).events.find((e) => e.kind === "peer")!;
			expect([
				cleared.from,
				cleared.senderAddress,
				cleared.relatedChildKey,
			]).toEqual([undefined, undefined, undefined]);
			expect(
				(
					await home.service.transcripts.image(parent.id, rootImg.id)
				).data.toString("base64"),
			).toBe(PNG_BASE64);

			const oldImg = (
				await home.service.transcripts.page(child.id)
			).events.find((e) => e.kind === "peer")!.images![0]!;
			const replacement = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
			update("draw", {
				sessionUpdate: "session_message",
				messageId: "incoming",
				content: [{ type: "image", mimeType: "image/gif", data: replacement }],
			});
			await children.flush();
			const newImg = (
				await home.service.transcripts.page(child.id)
			).events.find((e) => e.kind === "peer")!.images![0]!;
			expect(newImg.url).not.toBe(oldImg.url);
			expect(
				(
					await home.service.transcripts.image(child.id, newImg.id)
				).data.toString("base64"),
			).toBe(replacement);
		}));

	test("a message to a remote direct subagent reaches it through its home node", async () => {
		const oc = driverFor("opencode") as HarnessDriver;
		const sub = oc.subagents!,
			realList = sub.list,
			realDeliver = oc.push!.deliver;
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
			const parent = seed(home, {
				harness: "opencode",
				sessionId: "ses_parent",
				cwd: "/work/oc",
				project: "oc",
				branch: null,
				name: "oc-lead",
			});
			await home.service.subagents.refresh(parent.id);
			const parentAddr = `${home.service.machineId}/${parent.id}`;
			await until(
				() => Boolean(viewer.service.registry.find(parentAddr)),
				5000,
			);
			const id = `${parentAddr}/sub:ses_kid`;
			const dup = seed(home, {
				...parent,
				sessionId: "ses_kid",
				name: "explore",
			});
			await until(() => Boolean(viewer.service.registry.find(id)), 5000);
			expect(
				viewer.service.registry.find(`${home.service.machineId}/${dup.id}`),
			).toBeUndefined();

			const proj = () => viewer.service.subagents.get(id);
			home.service.registry.setNeedsYou(dup.id, {
				reason: "approval",
				detail: "Native permission",
			});
			await until(async () => (await proj()).needsYou === true);
			expect(home.service.subagents.counts(parent.id)).toMatchObject({
				running: 1,
				waiting: 1,
			});
			expect(home.service.registry.needsYou(parent.id)).toBeNull();
			expect(home.service.subagents.observations(parent.id)[0]?.needsYou).toBe(
				true,
			);
			home.service.registry.setNeedsYou(dup.id, null);
			await until(async () => !(await proj()).needsYou);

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
			expect((await get("viewer", `/subagents/${enc(id)}`)).body).toMatchObject(
				{
					messaging: { mode: "direct" },
					canSteer: true,
				},
			);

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
			const qPath = `/agents/${enc(id)}/queue`;
			await until(async () =>
				(await get("viewer", qPath)).body.items.some(
					(i: { messageId: string }) => i.messageId === quietId,
				),
			);
			for (const [act, body] of [
				["edit", { body: "revised child queue" }],
				["withdraw", {}],
			] as const)
				expect(
					(await postJson(`${qPath}/${quietId}/${act}`, body)).status,
				).toBe(200);
			expect(
				(await get("viewer", qPath)).body.items.some(
					(i: { messageId: string }) => i.messageId === quietId,
				),
			).toBe(false);

			const res = await postJson("/send", { ids: [id], body: "look at src/" });
			expect(res.status).toBe(200);
			const sent = (await res.json()) as { message: { id: string } };
			await until(() => delivered.length === 2, 5000);
			expect(delivered.every((p) => p.sessionId === "ses_kid")).toBe(true);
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
			const push: Message[] = [],
				childCommands: string[] = [];
			let childBusy = true,
				childStops = 0,
				parentStops = 0,
				parentCommands = 0;
			const parentCaller: Caller = {
				principal: { kind: "terminal" },
				closed: closing.signal,
				emit(e) {
					if (e === "interrupt") parentStops++;
					if (e === "control") parentCommands++;
				},
			};
			const childCaller: Caller = {
				principal: { kind: "terminal" },
				closed: closing.signal,
				emit(event, data) {
					if (event === "control") {
						const req = data as { requestId: string; line?: string };
						if (req.line) childCommands.push(req.line);
						queueMicrotask(
							() =>
								void home.service.handle(childCaller, "control_result", {
									requestId: req.requestId,
									result: "ok",
									commands: [
										{
											name: "model",
											source: "agent",
											argumentChoices: [
												{ value: "fixture/a", label: "Fixture" },
											],
										},
										{
											name: "skill:review",
											source: "skill",
											path: "/work/skills/review/SKILL.md",
										},
										{ name: "parent-terminal-only", source: "extension" },
									],
								}),
						);
					}
					if (event === "interrupt") {
						childStops++;
						queueMicrotask(
							() =>
								void home.service.handle(childCaller, "interrupt_result", {
									requestId: (data as { requestId: string }).requestId,
									result: childBusy ? "interrupted" : "not-running",
								}),
						);
					}
					if (event === "push")
						push.push((data as { message: Message }).message);
				},
			};
			try {
				const cwd = join(root, "omp-work");
				const parentLog = join(
					root,
					".omp/agent/sessions/-omp-work",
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

				const auth = await enrollOn(home),
					op = { kind: "human" as const, login: OWNER, node: "phone" };
				const catalog = await viewer.service.controls.commands(remoteChild, op);
				expect([
					catalog.runnable,
					catalog.commands.map((c) => c.name),
					(await viewer.service.subagents.get(remoteChild, op)).canCommands,
				]).toEqual([true, ["model", "skill:review"], true]);

				const signAct = async (
					action: "agents.command" | "queue.withdraw",
					params: Record<string, unknown>,
				) => {
					const opts = (await viewer.service.acting.options(
						op,
						action,
						{ agent: remoteChild },
						params,
					)) as { challenge: string };
					return auth.assert(opts, { origin: originOf("viewer") });
				};
				for (const line of ["/model fixture/a", "/skill:review src"]) {
					expect(
						await viewer.service.acting.run(
							op,
							"agents.command",
							{ agent: remoteChild },
							{ line },
							await signAct("agents.command", { line }),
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
					body: "waiting",
					priority: "fyi",
					replyTo: null,
					expectReply: false,
				});
				const mid = quiet.message.id;
				await expect(
					viewer.service.queue.act(op, remoteChild, mid, "withdraw"),
				).rejects.toThrow();
				const cancelled = await viewer.service.queue.act(
					op,
					remoteChild,
					mid,
					"withdraw",
					{ assertion: await signAct("queue.withdraw", { messageId: mid }) },
				);
				expect(cancelled.receipt?.state).toBe("withdrawn");
				expect(home.store.receipt(mid, child.id)?.state).toBe("withdrawn");

				const signStop = async () => {
					const opts = (await viewer.service.stopOptions(op, remoteChild)) as {
						challenge: string;
					};
					return auth.assert(opts, { origin: originOf("viewer") });
				};
				expect(
					(await viewer.service.subagents.get(remoteChild, op)).canStop,
				).toBe(true);
				expect(
					await viewer.service.stopAgent(op, remoteChild, await signStop()),
				).toMatchObject({
					agentId: child.id,
					result: "interrupted",
					via: "extension",
				});
				const stop = spyOn(
					home.service.interrupts,
					"stop",
				).mockImplementationOnce(async (_p, id) => ({
					agentId: id,
					result: "pending",
					via: "native-hook",
				}));
				try {
					expect(
						await viewer.service.stopAgent(op, remoteChild, await signStop()),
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
					await viewer.service.subagents.get(remoteChild, op),
				).toMatchObject({
					state: "idle",
					canStop: false,
				});
				expect(
					await viewer.service.stopAgent(op, remoteChild, pending),
				).toMatchObject({ agentId: child.id, result: "not-running" });
				expect([childStops, parentStops]).toEqual([2, 0]);
			} finally {
				closing.abort();
			}
		}));

	test("peer list sanitization preserves safe paths and drops foreign/bad rows", () => {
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
		for (const p of ["/tmp/work tree", "C:\\work\\project"])
			expect(cwd(p).cwd).toBe(p);
		for (const p of [null, "relative", "/a\x00b", "/a".repeat(2050)])
			expect(cwd(p).cwd).toBeNull();
		expect(cwd()).not.toHaveProperty("cwd");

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
		expect([list.items[1]!.name.length, list.running]).toEqual([80, 1]);
	});
});

test.each(["native", "managed"] as const)(
	"saved %s parent exposes its exact read-only children locally and across mesh",
	(mode) =>
		withEnv({ PULSAR_HOME: home.dir }, async () => {
			const native = mode === "native",
				sessionId = crypto.randomUUID(),
				decoyId = crypto.randomUUID();
			const parentId = `claude:${sessionId}`,
				otherId = `claude:${decoyId}`;
			const cwd = join(home.dir, sessionId, "parent"),
				childCwd = native ? cwd : join(home.dir, sessionId, "child"),
				siblingCwd = join(home.dir, decoyId, "child");
			for (const d of new Set([cwd, childCwd, siblingCwd])) {
				mkdirSync(d, { recursive: true });
				writeFileSync(join(d, "README.md"), d);
				g(d, "init", "-q");
			}
			symlinkSync(join(siblingCwd, "README.md"), join(childCwd, "outside.md"));
			writeFileSync(join(childCwd, ".env"), "PRIVATE=fixture");
			const key = native ? "owned" : hash("owned"),
				foreignKey = native ? "other" : hash("other");
			const childId = `${parentId}/sub:${key}`,
				falseId = `${parentId}/sub:${foreignKey}`;
			const history = new SessionHistory(home.store, home.name);
			const user = {
				kind: "human",
				login: OWNER,
				node: "phone",
				verified: true,
			} as const;
			for (const [id, session, child] of [
				[parentId, sessionId, "owned"],
				[otherId, decoyId, "other"],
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
					(await get(machine!, `${files}/content?path=README.md`)).body,
				).toMatchObject({ available: true, text: childCwd });
				expect(
					(await get(machine!, `${files}?q=README`)).body.items.map(
						(i: { path: string }) => i.path,
					),
				).toEqual(["README.md"]);
				const hidden = await get(machine!, `${files}/content?path=.env`);
				expect(hidden.body.kind).toBe("sensitive");
				expect(hidden.body.text).toBeUndefined();
				const tree = await get(machine!, `${files}/tree`);
				expect(tree.body.available).toBeTrue();
				const names = tree.body.entries.map((e: { name: string }) => e.name);
				expect(names).toContain("README.md");
				expect(names).not.toContain("outside.md");
				for (const bad of ["outside.md", "../parent/README.md"])
					expect(
						(await get(machine!, `${files}/content?path=${bad}`)).body
							.available,
					).toBeFalse();
				expect(
					(
						await get(
							machine!,
							`/agents/${enc(prefix + parentId)}/files/content?path=README.md`,
						)
					).body.text,
				).toBe(cwd);
				const foreign = await get(
					machine!,
					`/agents/${enc(prefix + falseId)}/files/content?path=README.md`,
				);
				expect(foreign.body.available).not.toBe(true);
				expect(foreign.body.text).toBeUndefined();
				const page = await get(
					machine!,
					`/agents/${enc(prefix + childId)}/transcript`,
				);
				expect(page.status).toBe(200);
				expect(page.body.available).toBe(true);
				expect(
					page.body.events.some((e: TranscriptEvent) =>
						e.text.includes("task for owned"),
					),
				).toBe(true);
				expect(
					page.body.events.some((e: TranscriptEvent) =>
						e.text.includes("task for other"),
					),
				).toBe(false);
				expect(
					(await get(machine!, `/agents/${enc(prefix + parentId)}`)).body,
				).toMatchObject({
					archived: true,
					subagents: { total: 1, running: 0, done: 1 },
				});
				const sub = await get(machine!, `/subagents/${enc(prefix + childId)}`);
				expect(sub.body).toMatchObject({
					id: prefix + childId,
					archived: true,
					state: "done",
					cwd: childCwd,
					canStop: false,
					hasTranscript: true,
				});
				expect(sub.body.parentMessageRecipient).toBeUndefined();
				expect(
					(await get(machine!, `/agents/${enc(prefix + parentId)}/subagents`))
						.body,
				).toMatchObject({
					items: [{ id: prefix + childId }],
					total: 1,
					running: 0,
				});
				expect(
					(await get(machine!, `/subagents/${enc(prefix + falseId)}`)).status,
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
			])
				expect(
					(
						await get(
							machine!,
							`/agents/${enc(prefix + childId)}/files/content?path=README.md`,
						)
					).body,
				).toMatchObject({ available: false, reason: "workspace_missing" });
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
