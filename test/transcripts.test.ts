import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import { hostSessionId, locatePiStyle } from "../src/harnesses/pi-sessions.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { Caller, Principal } from "../src/service/index.ts";
import { callEvent, resultEvents } from "../src/transcripts/summary.ts";
import {
	dedupe,
	MAX_READ,
	type ResolvedTranscript,
	TranscriptTailer,
} from "../src/transcripts/tailer.ts";
import {
	newParseState,
	type TranscriptEvent,
	type TranscriptPage,
} from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { registration, until, withEnv, withTempDir } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { jsonl, piEntry } from "./transcript-builders.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "transcripts"),
	CLAUDE = join(FIXTURES, "claude", "session.jsonl"),
	CODEX = join(
		FIXTURES,
		"codex",
		"rollout-2026-11-10T11-00-00-0000bbbb-1111-4222-8333-444455556666.jsonl",
	),
	PI = join(
		FIXTURES,
		"pi",
		"2026-11-10T12-00-00-000Z_0000dddd-1111-4222-8333-444455556666.jsonl",
	),
	OMP = join(
		FIXTURES,
		"omp",
		"2026-11-10T13-00-00-000Z_0000eeee-1111-4222-8333-444455556666.jsonl",
	),
	support = (id: string) => (driverFor(id) as HarnessDriver).transcript!,
	parseFile = (harness: string, file: string, skipFirst = false) => {
		let text = readFileSync(file, "utf8");
		if (skipFirst) text = text.slice(text.indexOf("\n") + 1);
		return dedupe(
			support(harness).parse(
				text,
				newParseState({ atStart: true, cwd: "/work/demo" }),
			),
		);
	},
	byId = (events: TranscriptEvent[], id: string) =>
		events.find((e) => e.id === id);

test("claude, codex, pi & omp parsers dedupe, skip preambles & detect notices", () => {
	const claude = parseFile("claude", CLAUDE),
		codex = parseFile("codex", CODEX);
	expect([
		claude.filter((e) => e.id === "msg_demo_A#1").length,
		byId(claude, "msg_demo_A#0")?.model,
		byId(claude, "u-0007")?.from,
		byId(claude, "msg_demo_S#0")?.sidechain,
		byId(claude, "sys-0001")?.text,
		byId(claude, "u-0009")?.from,
		byId(codex, "fc_1")?.tool?.summary,
		byId(codex, "ctc_1")?.tool?.summary,
		parseFile("pi", PI).map((e) => [e.id, e.role, e.kind]),
		parseFile("omp", OMP, true).map((e) => e.id),
	]).toEqual([
		1,
		"claude-fable-5-2",
		"codex-reviewer",
		"a0demo0subagent",
		"Conversation compacted",
		"docs-writer via pulsar",
		"Ran `rg -n fetchJson src` · exit 0",
		"Edited src/net.ts +2 −1",
		[
			["usr00001", "user", "text"],
			["ast00001#0", "assistant", "thinking"],
			["ast00001#1", "assistant", "tool_call"],
			["tr000001", "tool", "tool_result"],
			["cm000001", "peer", "peer"],
			["ast00002#0", "assistant", "text"],
		],
		["usr000e1", "ast000e1#0", "tr0000e1", "ast000e2#0"],
	]);
	for (const skip of ["Base directory for this skill", "(companion context)"])
		expect(claude.map((e) => e.text).join("\n")).not.toContain(skip);
});

test("locate worktrees, resumeKeys & omp activity/model", () =>
	withTempDir("pulsar-locate-", (dir) =>
		withEnv({ CLAUDE_CONFIG_DIR: dir, HOME: dir }, async () => {
			const folder = join(dir, "projects", "-work-demo");
			mkdirSync(folder, { recursive: true });
			copyFileSync(CLAUDE, join(folder, "sess-1.jsonl"));
			expect(
				await support("claude").locate({
					harness: "claude",
					sessionId: "sess-1",
					cwd: "/work/demo/.claude/worktrees/feature",
				}),
			).toEqual({ kind: "file", path: join(folder, "sess-1.jsonl") });

			const ompDir = join(dir, ".omp", "agent", "sessions", "-tmp");
			mkdirSync(join(ompDir, "2026-11-20T04-03-57-433Z_01a1f720"), {
				recursive: true,
			});
			const mine = join(ompDir, "2026-11-20T04-03-57-433Z_01a1f720.jsonl"),
				ag = {
					harness: "omp",
					sessionId: null,
					cwd: join(dir, "tmp"),
					meta: { resumeKey: "omp:01a1f720" },
				};
			writeFileSync(mine, "");
			expect([hostSessionId(ag), await locatePiStyle("omp", ag, dir)]).toEqual([
				"01a1f720",
				{ kind: "file", path: mine, headerLine: true },
			]);

			const rig = createServiceRig({ prefix: "act-omp" });
			try {
				const file = join(ompDir, "1_ours.jsonl"),
					msgLine = (message: unknown) =>
						`${JSON.stringify({ type: "message", message })}\n`;
				writeFileSync(
					file,
					msgLine({
						role: "assistant",
						model: "session-model",
						content: [
							{
								type: "toolCall",
								name: "bash",
								arguments: { command: "private" },
							},
						],
					}),
				);
				const own = rig.service.registry.upsert({
					...registration({
						harness: "omp",
						sessionId: "ours",
						cwd: join(dir, "tmp"),
						branch: null,
					}),
					meta: {},
					registered: true,
				});
				await rig.service.registry.refreshModels();
				await rig.service.registry.refreshActivity();
				expect([
					own.model,
					(await rig.service.app.agent({ kind: "terminal" }, own.id)).activity,
				]).toEqual(["session-model", "Requested a command"]);
				appendFileSync(
					file,
					msgLine({ role: "toolResult", toolName: "bash", content: "ok" }),
				);
				await rig.service.registry.refreshActivity();
				expect(
					(await rig.service.app.agent({ kind: "terminal" }, own.id)).activity,
				).toBe("Ran a command");
			} finally {
				rig.close();
			}
		}),
	));

describe("tailer & service transcripts", () => {
	let dir: string, tailer: TranscriptTailer;
	const sources = new Map<string, ResolvedTranscript>(),
		fileSource = (path: string, harness = "pi"): ResolvedTranscript => ({
			source: { kind: "file", path },
			parse: support(harness).parse,
			cwd: "/work/demo",
		}),
		make = (
			opts: Partial<ConstructorParameters<typeof TranscriptTailer>[0]> = {},
		) => {
			tailer?.close();
			tailer = new TranscriptTailer({
				resolve: (id) => sources.get(id) ?? null,
				pollMs: 20,
				...opts,
			});
			return tailer;
		},
		line = (id: string, text: string) => jsonl(piEntry("user", text, { id }));
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-tailer-"));
		sources.clear();
	});
	afterEach(() => {
		tailer?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("a small first page keeps the full scrollback reachable", async () => {
		const file = join(dir, "long.jsonl");
		const ids = Array.from({ length: 150 }, (_, i) => String(i));
		writeFileSync(file, ids.map((id) => line(id, `turn ${id}`)).join(""));
		sources.set("long", fileSource(file));
		make();
		const first = (await tailer.read("long"))!;
		expect(first.events).toHaveLength(60);
		const older = (await tailer.read("long", first.cursor))!;
		expect([...older.events, ...first.events].map((e) => e.id)).toEqual(
			parseFile("pi", file).map((e) => e.id),
		);
	});

	const watchReads = async (
		file: string,
		onRead: (bytes: number, reads: number) => void,
	) => {
		const fh = await open(file, "r");
		const proto = Object.getPrototypeOf(fh);
		await fh.close();
		const read = proto.read;
		let reads = 0;
		proto.read = async function (...args: unknown[]) {
			const out = await read.apply(this, args);
			onRead(out.bytesRead, ++reads);
			return out;
		};
		return () => {
			proto.read = read;
		};
	};

	test("a growing page window reads each byte once and splits no character", async () => {
		const file = join(dir, "wide.jsonl");
		// The odd line length moves every window edge through the 4-byte characters.
		writeFileSync(
			file,
			Array.from({ length: 90 }, (_, i) =>
				line(`w${i}`, `${"x".repeat(i % 5)}${"\u{1F680}é".repeat(40)}`),
			).join(""),
		);
		const whole = parseFile("pi", file);
		const size = readFileSync(file).length;
		appendFileSync(file, line("partial", "\u{1F680}").slice(0, -4));
		sources.set("w", fileSource(file));
		make({ pageBytes: 257, pageEvents: 500, pollMs: 60_000 });
		let bytes = 0;
		const restore = await watchReads(file, (n) => {
			bytes += n;
		});
		try {
			const page = (await tailer.read("w", String(size)))!;
			expect(page).toEqual({ events: whole, cursor: null });
			expect(bytes).toBe(size);
			const latest = (await tailer.read("w"))!;
			expect(latest.events).toEqual(whole.slice(-60));
		} finally {
			restore();
		}
	});

	test("a file replaced or cut while a page grows gives no mixed lines", async () => {
		const file = join(dir, "moving.jsonl");
		const text = (tag: string) =>
			Array.from({ length: 40 }, (_, i) =>
				line(`${tag}${i}`, `${tag} ${"y".repeat(100)}`),
			).join("");
		const during = async (change: () => void) => {
			writeFileSync(file, text("old"));
			sources.set("m", fileSource(file));
			make({ pageBytes: 1024, pageEvents: 500, pollMs: 60_000 });
			const size = readFileSync(file).length;
			const restore = await watchReads(file, (_, reads) => {
				if (reads === 1) change();
			});
			try {
				return (await tailer.read("m", String(size)))!.events.map((e) => e.id);
			} finally {
				restore();
			}
		};
		const old = Array.from({ length: 40 }, (_, i) => `old${i}`);
		// Windows refuses to rename over an open file.
		if (process.platform !== "win32")
			expect(
				await during(() => {
					writeFileSync(`${file}.new`, `${line("n", "z")}${text("new")}`);
					renameSync(`${file}.new`, file);
				}),
			).toEqual(old);
		const two = `${line("old0", `old ${"y".repeat(100)}`)}`.length * 2;
		expect(await during(() => truncateSync(file, two + 10))).toEqual(
			old.slice(0, 2),
		);
	});

	test("paging, cursors, live append, refcounting & gaps", async () => {
		const claudeFile = join(dir, "claude.jsonl");
		copyFileSync(CLAUDE, claudeFile);
		sources.set("c", fileSource(claudeFile, "claude"));
		make({ pageBytes: 256, pageEvents: 3 });
		const pages: TranscriptPage[] = [];
		let cursor: string | null | undefined;
		do {
			const page = (await tailer.read("c", cursor))!;
			pages.push(page);
			cursor = page.cursor;
		} while (cursor && pages.length < 50);
		expect(
			dedupe(pages.reverse().flatMap((p) => p.events)).map((e) => e.id),
		).toEqual(parseFile("claude", CLAUDE).map((e) => e.id));
		await expect(tailer.read("c", "abc")).rejects.toThrow(RangeError);

		const piFile = join(dir, "pi.jsonl"),
			lines = readFileSync(PI, "utf8").split("\n"),
			cut = lines.findIndex((l) => l.includes('"tr000001"'));
		writeFileSync(piFile, `${lines.slice(0, cut).join("\n")}\n`);
		sources.set("p", fileSource(piFile));
		make({ pollMs: 60_000, resolveMs: 25 });
		const events: TranscriptEvent[] = [],
			wait = (n: number) => until(() => events.length >= n, 2000),
			off = tailer.subscribe("p", (b) => events.push(...b));
		await tailer.ready("p");
		const next = line("live1", "hello");
		appendFileSync(piFile, next.slice(0, 20));
		await tailer.poke("p");
		expect(events).toHaveLength(0);
		appendFileSync(
			piFile,
			`${next.slice(20)}${line("large", "x".repeat(MAX_READ)).trimEnd()}\n`,
		);
		await tailer.poke("p");
		await wait(2);
		expect(events.map((e) => e.id)).toEqual(["live1", "large"]);

		events.length = 0;
		truncateSync(piFile, 0);
		writeFileSync(piFile, line("n1", "new start"));
		await tailer.poke("p");
		await wait(2);
		expect(events.map((e) => (e.kind === "system" ? "gap" : e.id))).toEqual([
			"gap",
			"n1",
		]);
		off();
		expect(tailer.watching).toBe(0);
	});

	test("an older page does not replace the current checklist", async () => {
		const todo = (id: string, ts: number, status: "completed" | "pending") => ({
			id,
			ts,
			role: "assistant" as const,
			kind: "text" as const,
			text: id,
			checklist: [{ text: "ship", status }],
		});
		const rig = createServiceRig({
			service: {
				transcripts: {
					resolve: () => ({
						source: {
							kind: "poll",
							fetch: async (cursor: string | null) =>
								cursor
									? { events: [todo("old", 1, "pending")], cursor: null }
									: { events: [todo("new", 2, "completed")], cursor: "old" },
						},
						parse: () => [],
					}),
				},
			},
		});
		try {
			const { transcripts } = rig.service,
				{ id } = rig.seedAgent();
			await transcripts.page(id, "old");
			expect(transcripts.checklist(id)?.[0]?.status).toBe("pending");
			await transcripts.page(id);
			await transcripts.page(id, "old");
			expect(transcripts.checklist(id)?.[0]?.status).toBe("completed");
		} finally {
			rig.close();
		}
	});

	test("service page, follow & ACLs", async () => {
		const file = join(dir, "svc-pi.jsonl");
		copyFileSync(PI, file);
		const rig = createServiceRig({
				prefix: "svc-tx",
				tempDir: true,
				db: ":memory:",
				service: {
					transcripts: {
						pollMs: 20,
						resolve: (a: Agent) =>
							a.sessionId === "with-log"
								? {
										source: { kind: "file", path: file },
										parse: support("pi").parse,
									}
								: null,
					},
				},
			}),
			fakeCaller = (principal: Principal) => {
				const ac = new AbortController(),
					events: Array<{ event: string; data: unknown }> = [];
				return {
					caller: {
						principal,
						closed: ac.signal,
						emit: (event: string, data: unknown) =>
							events.push({ event, data }),
					} as Caller,
					events,
					close: () => ac.abort(),
				};
			};
		try {
			const { service } = rig,
				agent = rig.seedAgent({ sessionId: "with-log" }),
				other = rig.seedAgent({ sessionId: "no-log" });
			expect((await service.transcripts.page(other.id)).missing).toBe(
				"not_found",
			);
			await expect(
				service.transcripts.page(agent.id, "not-a-cursor"),
			).rejects.toMatchObject({ code: "bad_cursor" });
			const read = (p: Principal) =>
				service.handle(fakeCaller(p).caller, "transcript.read", {
					agent: agent.id,
				}) as Promise<TranscriptPage>;
			expect(
				(await read({ kind: "agent", agentId: agent.id })).events.length,
			).toBeGreaterThan(0);
			await expect(
				read({ kind: "agent", agentId: other.id }),
			).rejects.toMatchObject({ code: "forbidden" });

			const op = fakeCaller({ kind: "terminal" });
			await service.handle(op.caller, "transcript.read", {
				agent: agent.id,
				follow: true,
			});
			appendFileSync(file, line("f1", "followed"));
			await until(() => op.events.length === 1, 2000);
			op.close();
		} finally {
			rig.close();
		}
	});
});

test("Codex displays public summary variants once and ignores private fields", () => {
	const lines = [
		{
			type: "response_item",
			payload: {
				type: "reasoning",
				id: "one",
				summary: ["First", { type: "summary_text", text: "Second" }],
				content: ["never display"],
			},
		},
		{
			type: "event_msg",
			payload: { type: "agent_reasoning", text: "First\nSecond" },
		},
		{
			type: "event_msg",
			payload: { type: "agent_reasoning_raw_content", text: "never display" },
		},
		{ type: "event_msg", payload: { type: "agent_reasoning", text: "Last" } },
	];
	const events = support("codex").parse(
		lines.map((x) => JSON.stringify(x)).join("\n"),
		newParseState(),
	);
	expect(events.map((e) => e.text)).toEqual(["First\nSecond", "Last"]);
});

test("Codex shows delivered agent text as a peer and links the exact sending call", () => {
	const parse = support("codex").parse;
	const state = newParseState();
	const read = (payload: object, type = "response_item") =>
		parse(JSON.stringify({ type, timestamp: 1234, payload }), state);
	const sealed = `gAAAA${"A".repeat(93)}==`;
	const thread = "00000000-0000-4000-8000-000000000042";
	const msg = {
		type: "agent_message",
		id: "received",
		author: "/root/reviewer",
		recipient: "/root",
		content: [
			{ type: "input_text", text: "First line" },
			{
				type: "encrypted_content",
				text: "never display",
				encrypted_content: sealed,
			},
			{ type: "input_text", text: "Second line" },
		],
	};
	const [peer] = read(msg);
	expect(peer).toMatchObject({
		id: "received",
		kind: "peer",
		role: "peer",
		from: "reviewer",
		senderAddress: "/root/reviewer",
		text: "First line\nSecond line",
	});
	expect(peer?.pulsar).toBeUndefined();
	expect(
		read({
			...msg,
			content: [{ type: "encrypted_content", encrypted_content: sealed }],
		}),
	).toEqual([]);
	expect(
		read(
			{ type: "agent_message", message: "assistant duplicate" },
			"event_msg",
		),
	).toEqual([]);
	for (const call_id of ["first", "second"])
		read({
			type: "function_call",
			call_id,
			name: "send_message",
			arguments: JSON.stringify({ target: "reviewer", message: sealed }),
		});
	read(
		{
			type: "item_completed",
			item: {
				type: "SubAgentActivity",
				id: "second",
				kind: "interacted",
				agent_thread_id: thread,
			},
		},
		"event_msg",
	);
	const result = (call_id: string) =>
		read({ type: "function_call_output", call_id, output: "" });
	expect(result("first")[0]?.relatedChildKey).toBeUndefined();
	expect(result("second")[0]?.relatedChildKey).toBe(thread);
});

test("prose about an exit code does not mark a shell call as failed", () => {
	const state = newParseState({ atStart: true, cwd: "/work/demo" }),
		base = { id: "x", ts: 1 } as Parameters<typeof callEvent>[1],
		edits = [{ path: "a.ts", status: "modified" as const }],
		result = (output: string, isError: boolean | undefined) => {
			callEvent(state, base, "Bash", "c1", { command: "cat notes.md" });
			const tool = resultEvents(state, base, "c1", output, isError, undefined, {
				edits,
			})[0]?.tool;
			return [
				tool?.summary?.split(" · ").at(-1),
				tool?.detail?.exitCode,
				!!tool?.detail?.edits,
			];
		};
	expect([
		result("# notes\nthe job failed with exit code 137", false),
		result("the job failed with exit code 137\nExit code: 0", false),
		result("Exit code 1\nis what it printed\nExit code: 0", false),
		result("tests stopped\nthe last job had exit code 0", true),
		result("boom\nExit code: 2", false),
		result("the job failed with exit code 137", undefined),
	]).toEqual([
		["exit 0", undefined, true],
		["exit 0", 0, true],
		["exit 0", 0, true],
		["failed", undefined, false],
		["exit 2", 2, false],
		["exit 137", 137, false],
	]);
});

test("shell summaries read the exit code from the edge lines only", () => {
	const state = newParseState({ atStart: true, cwd: "/work/demo" }),
		base = { id: "x", ts: 1 } as Parameters<typeof callEvent>[1],
		summary = (output: string, isError: boolean | undefined) => {
			callEvent(state, base, "Bash", "c1", { command: "cat notes.md" });
			return resultEvents(state, base, "c1", output, isError)[0]?.tool?.summary;
		};
	expect([
		summary("# notes\nthe job failed with exit code 137\ndone", false),
		summary("# notes\nthe job failed with exit code 137", false),
		summary("# notes\nthe job failed with exit code 137\ndone", true),
		summary("boom\nExit code: 2", undefined),
		summary("boom\nExit code: 2", true),
		summary("Exit code: 0\nfine", false),
		summary("boom\nExit code: 2", false),
		summary("boom\nCommand exited with code 1", false),
	]).toEqual([
		"Ran `cat notes.md` · exit 0",
		"Ran `cat notes.md` · exit 0",
		"Ran `cat notes.md` · failed",
		"Ran `cat notes.md` · exit 2",
		"Ran `cat notes.md` · exit 2",
		"Ran `cat notes.md` · exit 0",
		"Ran `cat notes.md` · exit 2",
		"Ran `cat notes.md` · exit 1",
	]);
});
