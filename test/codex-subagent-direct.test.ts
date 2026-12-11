import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codex } from "../src/harnesses/codex.ts";
import { codexInputPosition } from "../src/harnesses/codex-queue.ts";
import { codexControlSocket } from "../src/harnesses/codex-rpc.ts";
import { codexThreadHistory } from "../src/harnesses/codex-thread-history.ts";
import type { ProviderDelivery } from "../src/harnesses/types.ts";
import { patchFiles, patchText } from "../src/transcripts/describe.ts";
import { FakeCodex } from "./codex-fake.ts";
import { agentRecord } from "./subagent-fixtures.ts";

const parentId = "00000000-0000-4000-8000-000000000001";
const childId = "00000000-0000-4000-8000-000000000002";
const parent = agentRecord({
	id: `codex:${parentId}`,
	sessionId: parentId,
	harness: "codex",
});
const child = agentRecord({
	id: `${parent.id}/sub:${childId}`,
	harness: "codex",
	sessionId: childId,
	meta: { subagentOf: parent.id },
});
let server: FakeCodex, directory: string, previousHome: string | undefined;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pulsar-codex-"));
	previousHome = process.env.CODEX_HOME;
	process.env.CODEX_HOME = directory;
	const path = codexControlSocket();
	await mkdir(dirname(path), { recursive: true });
	server = new FakeCodex(path);
	await server.listen();
});
afterEach(async () => {
	await server.close();
	if (previousHome === undefined) delete process.env.CODEX_HOME;
	else process.env.CODEX_HOME = previousHome;
	await rm(directory, { recursive: true, force: true });
});

const rpcCalls = () =>
	server.calls
		.filter((c) => !["initialize", "initialized"].includes(c.method))
		.map((c) => c.method);
const count = (m: string) => server.calls.filter((c) => c.method === m).length;
const deliver = (
	t: typeof parent,
	text: string,
	p: "normal" | "urgent" = "normal",
	reserve?: Parameters<NonNullable<typeof codex.push>["deliver"]>[4],
) => codex.push!.deliver(t, text, p, "Operator", reserve);
const setThread = (
	id: string,
	status: string,
	extra: Record<string, unknown> = {},
) =>
	server.handlers.set("thread/read", () => ({
		thread: { id, status: { type: status }, ...extra },
	}));

test("archive read check, live child direct-input gating & nested rollout validation", async () => {
	const loaded = codex.nativeResume!.loaded!;
	let thread = {
		id: parentId,
		cwd: "/fixture",
		parentThreadId: null as string | null,
		status: { type: "notLoaded" },
	};
	server.handlers.set("thread/read", () => ({ thread }));
	expect(await loaded(parentId, "/fixture")).toBeNull();
	thread.status.type = "idle";
	expect(await loaded(parentId, "/fixture")).toBe("idle");
	thread.status.type = "active";
	expect(await loaded(parentId, "/fixture")).toBe("busy");
	thread = { ...thread, parentThreadId: childId };
	await expect(loaded(parentId, "/fixture")).rejects.toThrow(
		"different thread",
	);

	server.handlers.set("thread/list", () => ({
		data: [
			{
				id: childId,
				parentThreadId: parentId,
				agentNickname: "yes",
				canAcceptDirectInput: true,
				status: { type: "active" },
			},
			{
				id: "blocked",
				parentThreadId: parentId,
				agentNickname: "blocked",
				canAcceptDirectInput: false,
				status: { type: "active" },
			},
			{
				id: "other",
				parentThreadId: "unrelated",
				agentNickname: "other",
				canAcceptDirectInput: true,
				status: { type: "active" },
			},
		].map((t) => ({ ...t, updatedAt: Date.now() })),
	}));
	expect(
		(await codex.subagents!.list(parent)).map((s) => [s.name, s.direct]),
	).toEqual([
		["yes", true],
		["blocked", undefined],
	]);
	expect(server.calls[0]?.params).toHaveProperty(
		"capabilities.experimentalApi",
		true,
	);

	const file = join(directory, "archived-rollout.jsonl"),
		grandId = "00000000-0000-4000-8000-000000000003";
	server.handlers.set("thread/list", (p) =>
		p.cursor === "earlier"
			? { data: [{ id: childId, parentThreadId: parentId }], nextCursor: null }
			: {
					data: [
						{
							id: grandId,
							parentThreadId: childId,
							cwd: "/other-worktree",
							path: file,
						},
					],
					nextCursor: "earlier",
				},
	);
	const grand = (await codex.subagents!.list(parent)).find(
		(r) => r.key === grandId,
	)!;
	expect(grand).toMatchObject({ parentKey: childId, cwd: "/other-worktree" });
	for (const [id, parent_thread_id, valid] of [
		[grandId, childId, true],
		[grandId, parentId, false],
	] as const) {
		await writeFile(
			file,
			`${JSON.stringify({ type: "session_meta", payload: { id, source: { subagent: { thread_spawn: { parent_thread_id } } } } })}\n`,
		);
		expect(
			(await codex.subagents!.transcript!(parent, grand))?.source ?? null,
		).toEqual(valid ? { kind: "file", path: file } : null);
	}
});

test("direct start, queue rejection/recovery, urgent steer & turn-ended fallback", async () => {
	let accepting = true,
		item: { id: string; clientUserMessageId: unknown } | undefined;
	server.handlers.set("thread/read", () => ({
		thread: {
			id: childId,
			parentThreadId: parentId,
			canAcceptDirectInput: accepting,
			status: { type: "idle" },
		},
	}));
	server.handlers.set("thread/queue/add", (p) => {
		item = { id: "receipt", clientUserMessageId: p.clientUserMessageId };
		return { queuedSubmission: item };
	});
	server.handlers.set("thread/queue/list", () => ({ data: [item] }));
	server.handlers.set("thread/queue/start", () => ({
		turn: { id: "new-turn", status: "inProgress" },
	}));
	expect(await deliver(child, "Child-only message")).toEqual({
		ok: true,
		via: "codex-queue-start",
	});
	accepting = false;
	expect(await deliver(child, "Refuse stale capability")).toMatchObject({
		ok: false,
	});
	expect(rpcCalls()).toEqual([
		"thread/read",
		"thread/queue/add",
		"thread/queue/list",
		"thread/queue/start",
		"thread/read",
	]);

	server.calls.length = 0;
	setThread(childId, "idle", {
		parentThreadId: parentId,
		canAcceptDirectInput: true,
	});
	server.handlers.set("thread/queue/add", () => {
		throw new Error(
			"direct app-server input is not allowed for multi-agent v2 sub-agents",
		);
	});
	expect(await deliver(child, "One attempt")).toMatchObject({
		ok: false,
		detail: expect.stringContaining("direct app-server input is not allowed"),
	});
	expect(rpcCalls()).toEqual(["thread/read", "thread/queue/add"]);

	let status = "idle";
	server.calls.length = 0;
	server.handlers.set("thread/read", () => ({
		thread: { id: parentId, status: { type: status } },
	}));
	server.handlers.set("thread/queue/add", (p) => {
		item = { id: "sub", clientUserMessageId: p.clientUserMessageId };
		return { queuedSubmission: item };
	});
	server.handlers.set("thread/queue/start", () => {
		status = "active";
		return { turn: { id: "turn", status: "inProgress" } };
	});
	expect(
		await Promise.all([deliver(parent, "First"), deliver(parent, "Second")]),
	).toMatchObject([
		{ ok: true, via: "codex-queue-start" },
		{ ok: true, via: "codex-queue" },
	]);
	expect([count("thread/queue/start"), count("thread/queue/add")]).toEqual([
		1, 2,
	]);

	server.calls.length = 0;
	setThread(childId, "idle", {
		parentThreadId: parentId,
		canAcceptDirectInput: true,
	});
	server.handlers.set("thread/queue/add", (p) => {
		item = { id: "new-sub", clientUserMessageId: p.clientUserMessageId };
		server.dropClients();
		return {};
	});
	server.handlers.set("thread/queue/list", () => ({
		data: [{ id: "existing", clientUserMessageId: "existing-id" }, item],
	}));
	expect(await deliver(child, "New item")).toMatchObject({
		ok: true,
		via: "codex-queue",
		detail: expect.stringContaining("not yet confirmed"),
	});

	setThread(childId, "active", {
		parentThreadId: parentId,
		canAcceptDirectInput: true,
	});
	server.handlers.set("thread/turns/list", () => ({
		data: [{ id: "working-turn", status: "inProgress" }],
	}));
	server.handlers.set("turn/steer", () => ({ turnId: "working-turn" }));
	expect(await deliver(child, "Use this input", "urgent")).toEqual({
		ok: true,
		via: "codex-steer",
	});

	server.handlers.set("turn/steer", () => {
		setThread(childId, "idle", {
			parentThreadId: parentId,
			canAcceptDirectInput: true,
		});
		throw new Error("no active turn to steer");
	});
	server.handlers.set("thread/queue/add", (p) => ({
		queuedSubmission: {
			id: "queued-once",
			clientUserMessageId: p.clientUserMessageId,
		},
	}));
	expect(await deliver(child, "Keep this input", "urgent")).toMatchObject({
		ok: true,
		via: "codex-queue",
	});

	server.calls.length = 0;
	setThread(childId, "active", {
		parentThreadId: parentId,
		canAcceptDirectInput: true,
	});
	server.handlers.set("turn/steer", () => ({}));
	expect(await deliver(child, "Only once", "urgent")).toMatchObject({
		ok: false,
		via: "codex-steer",
		uncertain: true,
	});
	expect(count("thread/queue/add")).toBe(0);

	setThread(childId, "idle", {
		parentThreadId: parentId,
		canAcceptDirectInput: true,
	});
	const reservations: ProviderDelivery[] = [];
	server.handlers.set("thread/queue/add", () => {
		server.dropClients();
		return {};
	});
	const receipt = await deliver(child, "Uncertain once", "normal", (id) => {
		if (id) reservations.push(id);
		return true;
	});
	expect(receipt.uncertain).toBe(true);
	const exact = reservations[0]!;
	server.handlers.set("thread/turns/list", () => ({
		data: [
			{
				items: [
					{ type: "agentMessage", clientId: exact.inputId },
					{ type: "userMessage", clientId: parentId },
				],
			},
		],
	}));
	expect(await codexInputPosition(exact)).toBe(-1);
	server.handlers.set("thread/turns/list", () => ({
		data: [{ items: [{ type: "userMessage", clientId: exact.inputId }] }],
	}));
	expect(await codexInputPosition(exact)).toBe(0);
});

test("paged history, patches, tool outcomes, compaction & Stop turn verification", async () => {
	server.handlers.set("thread/list", () => ({
		data: [{ id: childId, parentThreadId: parentId }],
	}));
	const [sub] = await codex.subagents!.list(parent),
		own = await codex.subagents!.transcript!(parent, sub!);
	if (own?.source.kind !== "poll") throw new Error("expected app-server");
	server.handlers.set("thread/turns/list", (p) =>
		p.cursor === "earlier"
			? {
					data: [
						{
							startedAt: 8,
							items: [
								{
									id: "user",
									type: "userMessage",
									content: [{ type: "text", text: "My first prompt" }],
								},
							],
						},
					],
				}
			: {
					data: [
						{
							startedAt: 10,
							items: [
								{ type: "agentMessage", id: "reply", text: "Latest reply" },
							],
						},
						{
							startedAt: 9,
							items: [
								{
									type: "reasoning",
									id: "summary",
									summary: ["Public summary"],
									content: ["private data"],
								},
								{
									type: "collabAgentToolCall",
									id: "spawn",
									tool: "spawnAgent",
									status: "completed",
									receiverThreadIds: ["00000000-0000-4000-8000-000000000004"],
									agentsStates: { selected: { status: "running" } },
								},
								{
									type: "commandExecution",
									id: "cmd",
									command: "false",
									aggregatedOutput: "failed check",
									exitCode: 1,
									status: "failed",
								},
							],
						},
					],
					nextCursor: "earlier",
				},
	);
	const page = await own.source.fetch(null);
	expect([
		page.cursor,
		page.events.at(-1)?.text,
		page.events[0]?.text,
		JSON.stringify(page.events).includes("private data"),
	]).toEqual(["earlier", "Latest reply", "Public summary", false]);
	expect(page.events.find((e) => e.id === "spawn#output")?.tool).toMatchObject({
		name: "spawn_agent",
		detail: { spawnedChildKey: "00000000-0000-4000-8000-000000000004" },
	});
	expect([
		page.events.find((e) => e.id === "cmd#output")?.tool?.isError,
		(await own.source.fetch(page.cursor)).events[0]?.text,
	]).toEqual([true, "My first prompt"]);

	server.handlers.set("thread/turns/list", () => ({
		data: [
			{
				items: [
					{
						id: "f",
						type: "fileChange",
						status: "completed",
						startedAtMs: 1700000000012,
						changes: [
							{ kind: { type: "add" }, path: "new.ts", diff: "new\n" },
							{ kind: { type: "delete" }, path: "old.ts", diff: "old\n" },
							{
								kind: { type: "update", move_path: "after.ts" },
								path: "before.ts",
								diff: "--- before.ts\n+++ after.ts\n@@ -1 +1 @@\n-old\n+replacement",
							},
						],
					},
					{
						id: "wait",
						type: "functionCallOutput",
						name: "wait",
						namespace: "functions",
						output: "",
					},
					{
						id: "result",
						type: "functionCallOutput",
						name: "read",
						output: "hello",
					},
					{
						id: "hidden",
						type: "reasoning",
						summary: [],
						content: ["private raw text"],
					},
					{ id: "compact", type: "contextCompaction" },
				],
			},
		],
	}));
	const { events } = await codexThreadHistory(childId, null, parent.cwd),
		call = events.find((e) => e.kind === "tool_call" && e.id === "f")!;
	expect(patchFiles(patchText(call.tool?.input))).toMatchObject([
		{ path: "new.ts", op: "add", added: 1, removed: 0 },
		{ path: "old.ts", op: "delete", added: 0, removed: 1 },
		{ path: "before.ts", moveTo: "after.ts", added: 1, removed: 1 },
	]);
	expect(events.find((e) => e.id === "result")).toMatchObject({
		text: "hello",
		tool: { name: "read" },
	});
	expect([
		events.find((e) => e.id === "hidden")?.subtype,
		events.some((e) => e.id === "wait"),
		events.find((e) => e.id === "compact")?.subtype,
	]).toEqual(["hidden", false, "compacted"]);

	let status = "interrupted",
		turnVisible = true,
		requested = false;
	server.handlers.set("thread/turns/list", (p) => {
		if (p.limit === 1)
			return { data: [{ id: "selected", status: "inProgress" }] };
		expect(requested).toBe(true);
		return {
			data: [
				{ id: "newer", status: "inProgress" },
				...(turnVisible ? [{ id: "selected", status }] : []),
			],
		};
	});
	server.handlers.set("turn/interrupt", () => {
		requested = true;
		return {};
	});
	for (const [nextStatus, visible, want] of [
		["interrupted", true, "interrupted"],
		["completed", true, "not-running"],
		["inProgress", false, "pending"],
	] as const) {
		status = nextStatus;
		turnVisible = visible;
		expect(await codex.interrupt!(parent)).toMatchObject({ result: want });
	}
	server.handlers.set("turn/interrupt", () => {
		throw Error("expected active turn id selected");
	});
	expect(await codex.interrupt!(parent)).toMatchObject({
		result: "not-running",
	});
});
