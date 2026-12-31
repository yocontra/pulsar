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

const parentId = "00000000-0000-4000-8000-000000000001",
	childId = "00000000-0000-4000-8000-000000000002",
	grandId = "00000000-0000-4000-8000-000000000003",
	parent = agentRecord({
		id: `codex:${parentId}`,
		sessionId: parentId,
		harness: "codex",
	}),
	child = agentRecord({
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
			.map((c) => c.method),
	count = (m: string) => server.calls.filter((c) => c.method === m).length,
	deliver = (
		t: typeof parent,
		text: string,
		p: "normal" | "urgent" = "normal",
		reserve?: Parameters<NonNullable<typeof codex.push>["deliver"]>[4],
	) => codex.push!.deliver(t, text, p, "Operator", reserve),
	setHandler = (m: string, fn: (p: Record<string, unknown>) => unknown) =>
		server.handlers.set(m, fn),
	setThread = (
		id: string,
		status: string,
		extra: Record<string, unknown> = {},
	) =>
		setHandler("thread/read", () => ({
			thread: { id, status: { type: status }, ...extra },
		}));

test("archive read check, live child direct-input gating & nested rollout validation", async () => {
	const loaded = codex.nativeResume!.loaded!;
	let thread: Record<string, unknown> = {
		id: parentId,
		cwd: "/fixture",
		parentThreadId: null,
		status: { type: "notLoaded" },
	};
	setHandler("thread/read", () => ({ thread }));
	expect(await loaded(parentId, "/fixture")).toBeNull();
	thread = { ...thread, status: { type: "idle" } };
	expect(await loaded(parentId, "/fixture")).toBe("idle");
	thread = { ...thread, parentThreadId: childId };
	await expect(loaded(parentId, "/fixture")).rejects.toThrow(
		"different thread",
	);

	const mk = (id: string, pId: string, name: string, direct: boolean) => ({
		id,
		parentThreadId: pId,
		agentNickname: name,
		canAcceptDirectInput: direct,
		status: { type: "active" },
		updatedAt: Date.now(),
	});
	setHandler("thread/list", () => ({
		data: [
			mk(childId, parentId, "yes", true),
			mk("blocked", parentId, "blocked", false),
			mk("other", "unrelated", "other", true),
		],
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

	const file = join(directory, "archived-rollout.jsonl");
	setHandler("thread/list", (p) =>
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
	for (const [parent_thread_id, valid] of [
		[childId, true],
		[parentId, false],
	] as const) {
		await writeFile(
			file,
			`${JSON.stringify({ type: "session_meta", payload: { id: grandId, source: { subagent: { thread_spawn: { parent_thread_id } } } } })}\n`,
		);
		expect(
			(await codex.subagents!.transcript!(parent, grand))?.source ?? null,
		).toEqual(valid ? { kind: "file", path: file } : null);
	}
});

test("direct start, queue rejection/recovery, urgent steer & turn-ended fallback", async () => {
	let accepting = true,
		item: { id: string; clientUserMessageId: unknown } | undefined;
	setHandler("thread/read", () => ({
		thread: {
			id: childId,
			parentThreadId: parentId,
			canAcceptDirectInput: accepting,
			status: { type: "idle" },
		},
	}));
	setHandler("thread/queue/add", (p) => {
		item = { id: "receipt", clientUserMessageId: p.clientUserMessageId };
		return { queuedSubmission: item };
	});
	setHandler("thread/queue/list", () => ({ data: [item] }));
	setHandler("thread/queue/start", () => ({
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
	setHandler("thread/queue/add", () => {
		throw new Error(
			"direct app-server input is not allowed for multi-agent v2",
		);
	});
	expect(await deliver(child, "One attempt")).toMatchObject({
		ok: false,
		detail: expect.stringContaining("direct app-server input is not allowed"),
	});
	expect(rpcCalls()).toEqual(["thread/read", "thread/queue/add"]);

	setHandler("thread/queue/add", (p) => {
		item = { id: "new-sub", clientUserMessageId: p.clientUserMessageId };
		server.dropClients();
		return {};
	});
	setHandler("thread/queue/list", () => ({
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
	setHandler("thread/turns/list", () => ({
		data: [{ id: "working-turn", status: "inProgress" }],
	}));
	setHandler("turn/steer", () => ({ turnId: "working-turn" }));
	expect(await deliver(child, "Use this input", "urgent")).toEqual({
		ok: true,
		via: "codex-steer",
	});

	setHandler("turn/steer", () => {
		setThread(childId, "idle", {
			parentThreadId: parentId,
			canAcceptDirectInput: true,
		});
		throw new Error("no active turn to steer");
	});
	setHandler("thread/queue/add", (p) => ({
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
	setHandler("turn/steer", () => ({}));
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
	setHandler("thread/queue/add", () => {
		server.dropClients();
		return {};
	});
	const receipt = await deliver(child, "Uncertain once", "normal", (id) => {
		if (id) reservations.push(id);
		return true;
	});
	expect(receipt.uncertain).toBe(true);
	const exact = reservations[0]!;
	setHandler("thread/turns/list", () => ({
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
	setHandler("thread/turns/list", () => ({
		data: [{ items: [{ type: "userMessage", clientId: exact.inputId }] }],
	}));
	expect(await codexInputPosition(exact)).toBe(0);
});

test("paged history, patches, tool outcomes, compaction & Stop turn verification", async () => {
	setHandler("thread/list", () => ({
		data: [{ id: childId, parentThreadId: parentId }],
	}));
	const [sub] = await codex.subagents!.list(parent),
		own = await codex.subagents!.transcript!(parent, sub!);
	if (own?.source.kind !== "poll") throw new Error("expected app-server");
	setHandler("thread/turns/list", (p) =>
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
									type: "reasoning",
									id: "hidden",
									summary: [],
									content: ["private raw text"],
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
								{
									id: "f",
									type: "fileChange",
									status: "completed",
									startedAtMs: 1700000000012,
									changes: [
										{ kind: { type: "add" }, path: "new.ts", diff: "new\n" },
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
									id: "compact",
									type: "contextCompaction",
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
		JSON.stringify(page.events).includes("private"),
		page.events.find((e) => e.id === "cmd#output")?.tool?.isError,
		page.events.find((e) => e.id === "hidden")?.subtype,
		page.events.some((e) => e.id === "wait"),
		page.events.find((e) => e.id === "compact")?.subtype,
		(await own.source.fetch(page.cursor)).events[0]?.text,
	]).toEqual([
		"earlier",
		"Latest reply",
		"Public summary",
		false,
		true,
		"hidden",
		false,
		"compacted",
		"My first prompt",
	]);
	expect(page.events.find((e) => e.id === "spawn#output")?.tool).toMatchObject({
		name: "spawn_agent",
		detail: { spawnedChildKey: "00000000-0000-4000-8000-000000000004" },
	});
	const { events } = await codexThreadHistory(childId, null, parent.cwd),
		call = events.find((e) => e.kind === "tool_call" && e.id === "f")!;
	expect(patchFiles(patchText(call.tool?.input))).toMatchObject([
		{ path: "new.ts", op: "add", added: 1, removed: 0 },
		{ path: "before.ts", moveTo: "after.ts", added: 1, removed: 1 },
	]);

	let status = "interrupted",
		turnVisible = true,
		requested = false;
	setHandler("thread/turns/list", (p) => {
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
	setHandler("turn/interrupt", () => {
		requested = true;
		return {};
	});
	for (const [nextStatus, visible, want] of [
		["interrupted", true, "interrupted"],
		["inProgress", false, "pending"],
	] as const) {
		status = nextStatus;
		turnVisible = visible;
		expect(await codex.interrupt!(parent)).toMatchObject({ result: want });
	}
	setHandler("turn/interrupt", () => {
		throw Error("expected active turn id selected");
	});
	expect(await codex.interrupt!(parent)).toMatchObject({
		result: "not-running",
	});
});

const historyOf = async (...items: unknown[]) => {
	setHandler("thread/turns/list", () => ({
		data: [{ startedAt: 1700000000, items }],
	}));
	return (await codexThreadHistory(childId, null, "/w")).events;
};

test("a Codex command that was denied or never started is shown as failed", async () => {
	const command = (id: string, status: string, exitCode: number | null) => ({
			type: "commandExecution",
			id,
			command: "rm x",
			aggregatedOutput: id === "prose" ? "the job had exit code 0" : null,
			exitCode,
			status,
		}),
		events = await historyOf(
			command("denied", "declined", null),
			command("prose", "failed", null),
			command("code", "failed", 2),
			command("fine", "completed", 0),
			command("unknown", "completed", null),
		),
		tool = (id: string) => events.find((e) => e.id === `${id}#output`)?.tool;
	expect(
		["denied", "prose", "code", "fine", "unknown"].map((id) => [
			tool(id)?.isError,
			tool(id)?.summary,
		]),
	).toEqual([
		[true, "Ran `rm x` · failed"],
		[true, "Ran `rm x` · failed"],
		[true, "Ran `rm x` · exit 2"],
		[false, "Ran `rm x` · exit 0"],
		[undefined, "Ran `rm x`"],
	]);
});

test("a deleted Codex file with Windows line endings keeps clean diff lines", async () => {
	const events = await historyOf({
			id: "f",
			type: "fileChange",
			status: "completed",
			changes: [
				{ kind: { type: "delete" }, path: "old.txt", diff: "a\r\n\r\nb\r\n" },
				{ kind: { type: "add" }, path: "new.txt", diff: "c\n\nd\n" },
			],
		}),
		call = events.find((e) => e.id === "f")!;
	expect(patchFiles(patchText(call.tool?.input))).toMatchObject([
		{ path: "old.txt", lines: ["-a", "-", "-b"], removed: 3 },
		{ path: "new.txt", lines: ["+c", "+", "+d"], added: 3 },
	]);
});

test("a very large deleted Codex file does not break the history page", async () => {
	const events = await historyOf({
		id: "big",
		type: "fileChange",
		status: "completed",
		changes: [
			{
				kind: { type: "delete" },
				path: "big.txt",
				diff: "x\n".repeat(700_000),
			},
		],
	});
	expect(events.some((e) => e.id === "big")).toBe(true);
});
