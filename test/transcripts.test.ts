import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	truncateSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteTranscriptReader } from "../src/federation/transcripts.ts";
import { claudeTranscript } from "../src/harnesses/claude.ts";
import { codexMissRetry } from "../src/harnesses/codex.ts";
import { driverFor, extensionHostFor } from "../src/harnesses/index.ts";
import { piStyleActivity } from "../src/harnesses/pi-session-metadata.ts";
import {
	hostSessionId,
	locatePiStyle,
	piSessionFile,
	sessionFolderNames,
} from "../src/harnesses/pi-sessions.ts";
import { isOmpHost } from "../src/harnesses/simple-ident.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import { RpcError } from "../src/rpc.ts";
import {
	type Caller,
	type Principal,
	PulsarService,
} from "../src/service/index.ts";
import { driverMissing, subagentMissing } from "../src/service/transcripts.ts";
import {
	dedupe,
	MAX_READ,
	type ResolvedTranscript,
	TranscriptTailer,
} from "../src/transcripts/tailer.ts";
import {
	newParseState,
	TOOL_OUTPUT_CAP,
	type TranscriptEvent,
	type TranscriptPage,
} from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { registration, until, withEnv, withTempDir } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { jsonl, piEntry } from "./transcript-builders.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "transcripts");
const CLAUDE = join(FIXTURES, "claude", "session.jsonl");
const CODEX = join(
	FIXTURES,
	"codex",
	"rollout-2026-11-10T11-00-00-0000bbbb-1111-4222-8333-444455556666.jsonl",
);
const CODEX_FORK = join(FIXTURES, "codex", "fork.jsonl");
const PI = join(
	FIXTURES,
	"pi",
	"2026-11-10T12-00-00-000Z_0000dddd-1111-4222-8333-444455556666.jsonl",
);
const OMP = join(
	FIXTURES,
	"omp",
	"2026-11-10T13-00-00-000Z_0000eeee-1111-4222-8333-444455556666.jsonl",
);

const support = (id: string) => {
	const t = (driverFor(id) as HarnessDriver).transcript;
	if (!t) throw new Error(`${id} has no transcript support`);
	return t;
};
function parseFile(harness: string, file: string, skipFirstLine = false) {
	let text = readFileSync(file, "utf8");
	if (skipFirstLine) text = text.slice(text.indexOf("\n") + 1);
	return dedupe(
		support(harness).parse(
			text,
			newParseState({ atStart: true, cwd: "/work/demo" }),
		),
	);
}
const byId = (events: TranscriptEvent[], id: string) =>
	events.find((e) => e.id === id);
function idsLineByLine(harness: string, file: string) {
	const ids = new Set<string>();
	for (const l of readFileSync(file, "utf8").split("\n")) {
		if (!l) continue;
		for (const e of support(harness).parse(
			l,
			newParseState({ atStart: false, cwd: "/work/demo" }),
		))
			ids.add(e.id);
	}
	return ids;
}

describe("claude transcript", () => {
	const events = parseFile("claude", CLAUDE);
	test("parses prompts, thinking, deduped blocks, tools, peers, notifications, sidechain, and compaction", () => {
		expect(events[0]).toMatchObject({
			id: "u-0001",
			role: "user",
			kind: "text",
			text: "Fix the token refresh race in src/auth/session.ts",
			ts: Date.parse("2026-11-10T10:00:01.000Z"),
		});
		expect(byId(events, "msg_demo_A#0")).toMatchObject({
			kind: "thinking",
			model: "claude-fable-5-2",
		});
		const raw = support("claude").parse(
			readFileSync(CLAUDE, "utf8"),
			newParseState({ atStart: true }),
		);
		expect(raw.filter((e) => e.id === "msg_demo_A#1")).toHaveLength(2);
		const block = events.filter((e) => e.id === "msg_demo_A#1");
		expect(block).toHaveLength(1);
		expect(block[0]!.text).toBe(
			"I'll read the session module first, then fix the race.",
		);
		expect(events.indexOf(block[0]!)).toBeLessThan(
			events.findIndex((e) => e.id === "msg_demo_A#2"),
		);
		expect(byId(events, "msg_demo_A#2")?.tool).toMatchObject({
			name: "Read",
			callId: "toolu_demo_01",
			summary: "Read src/auth/session.ts · 4 lines",
		});
		const readRes = byId(events, "u-0002#0");
		expect(readRes).toMatchObject({
			role: "tool",
			kind: "tool_result",
			tool: { name: "Read", callId: "toolu_demo_01" },
		});
		expect(readRes?.text).toContain("export async function getToken()");
		expect(byId(events, "msg_demo_B#0")?.tool?.summary).toBe(
			"Edited src/auth/session.ts +3 −1",
		);
		expect(byId(events, "msg_demo_C#0")?.tool).toMatchObject({
			summary: "Ran `bun test auth` · exit 1",
			isError: true,
		});
		expect(byId(events, "u-0004#0")?.tool?.isError).toBe(true);
		expect(byId(events, "u-0007")).toMatchObject({
			role: "peer",
			kind: "peer",
			from: "codex-reviewer",
			text: "I'm touching session.ts too, hold refresh() for a minute.",
		});
		expect(byId(events, "u-0008")).toMatchObject({
			role: "system",
			kind: "system",
			text: 'Background command "bun run build" completed (exit code 0)',
		});
		expect(byId(events, "msg_demo_S#0")?.sidechain).toBe("a0demo0subagent");
		expect(byId(events, "msg_demo_D#0")?.sidechain).toBeUndefined();
		expect(byId(events, "sys-0001")).toMatchObject({
			kind: "system",
			text: "Conversation compacted",
		});
		expect(byId(events, "u-0009")).toMatchObject({
			role: "peer",
			from: "docs-writer via pulsar",
			text: "README updated for the lock change.",
		});
		expect(byId(events, "u-0010")).toMatchObject({
			role: "user",
			text: "/model fable",
		});
		const all = events.map((e) => e.text).join("\n");
		for (const skip of [
			"Base directory for this skill",
			"(companion context)",
			"(request body)",
			"Fix token refresh race",
			"This session is being continued",
		])
			expect(all).not.toContain(skip);
		expect(events.some((e) => e.id.startsWith("att-"))).toBe(false);
		const alone = idsLineByLine("claude", CLAUDE);
		for (const e of events) expect(alone.has(e.id)).toBe(true);
	});

	test("tool output over the cap is cut and marked truncated", () => {
		const call = JSON.stringify({
			type: "assistant",
			uuid: "a-big",
			apiBlockIndex: 0,
			timestamp: "2026-11-10T10:00:00.000Z",
			message: {
				id: "msg_big",
				content: [
					{
						type: "tool_use",
						id: "toolu_big",
						name: "Bash",
						input: { command: "cat big.log" },
					},
				],
			},
		});
		const result = JSON.stringify({
			type: "user",
			uuid: "u-big",
			timestamp: "2026-11-10T10:00:01.000Z",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_big",
						is_error: false,
						content: "x".repeat(10_000),
					},
				],
			},
		});
		const out = support("claude").parse(
			`${call}\n${result}\n`,
			newParseState(),
		);
		const res = out.find((e) => e.kind === "tool_result")!;
		expect(res.text).toHaveLength(TOOL_OUTPUT_CAP);
		expect(res.tool).toMatchObject({ truncated: true, name: "Bash" });
		expect(
			out.find((e) => e.id === "msg_big#0" && e.tool?.isError === false),
		).toBeDefined();
	});
});

describe("codex, pi and omp transcripts", () => {
	const events = parseFile("codex", CODEX);
	test("codex: skips preambles, parses reasoning/tools/peers/model and forked timestamps", () => {
		const all = events.map((e) => e.text).join("\n");
		for (const skip of ["You are Codex", "AGENTS.md", "environment_context"])
			expect(all).not.toContain(skip);
		expect(events[0]).toMatchObject({
			id: "msg_user_1",
			role: "user",
			text: "Add retry to the fetch helper",
			ts: 1794308401100,
		});
		expect(byId(events, "rs_1")).toMatchObject({
			kind: "thinking",
			text: "Looking for the fetch helper.",
			model: "gpt-5.5",
		});
		expect(byId(events, "rs_2")).toMatchObject({
			kind: "thinking",
			subtype: "hidden",
			text: "",
		});
		expect(byId(events, "fc_1")?.tool).toMatchObject({
			name: "exec_command",
			callId: "call_demo_1",
			input: { cmd: "rg -n fetchJson src" },
			summary: "Ran `rg -n fetchJson src` · exit 0",
			isError: false,
		});
		expect(byId(events, "fco_1")?.text).toContain(
			"src/net.ts:12:export function fetchJson",
		);
		expect(byId(events, "ctc_1")?.tool?.summary).toBe(
			"Edited src/net.ts +2 −1",
		);
		expect(byId(events, "ctco_1")?.tool).toMatchObject({
			name: "apply_patch",
			callId: "call_demo_2",
		});
		expect(byId(events, "fc_2")?.tool).toMatchObject({
			summary: "Ran `bun test net` · exit 1",
			isError: true,
		});
		expect(byId(events, "msg_user_2")).toMatchObject({
			role: "peer",
			kind: "peer",
			from: "claude@demo",
			text: "Please hold off on src/net.ts, I'm in it.",
		});
		expect(events.at(-1)).toMatchObject({
			id: "msg_asst_1",
			role: "assistant",
			kind: "text",
			text: "Done: fetchJson now retries.",
			model: "gpt-5.5",
		});
		const fork = parseFile("codex", CODEX_FORK);
		expect(fork.map((e) => [e.id, e.ts])).toEqual([
			["msg_user_1", 1794308401100],
			["msg_asst_1", 1794308408000],
			["msg_user_9", Date.parse("2026-11-12T09:00:05.000Z")],
		]);
		const alone = idsLineByLine("codex", CODEX);
		for (const e of events) expect(alone.has(e.id)).toBe(true);
		const plain = JSON.stringify({
			timestamp: "2026-11-10T11:00:00.000Z",
			type: "response_item",
			payload: {
				type: "message",
				id: "m1",
				role: "user",
				content: [{ type: "input_text", text: "a plain first prompt" }],
			},
		});
		expect(
			support("codex").parse(plain, newParseState({ atStart: true })),
		).toHaveLength(1);
		const st = newParseState({ atStart: true });
		support("codex").parse(plain, st);
		expect(
			support("codex").parse(plain.replace('"m1"', '"m2"'), st),
		).toHaveLength(1);
	});

	test("pi and omp: messages, tool pairing, title skip, and batch async-result notices", () => {
		const piEv = parseFile("pi", PI);
		expect(piEv.map((e) => [e.id, e.role, e.kind])).toEqual([
			["usr00001", "user", "text"],
			["ast00001#0", "assistant", "thinking"],
			["ast00001#1", "assistant", "tool_call"],
			["tr000001", "tool", "tool_result"],
			["cm000001", "peer", "peer"],
			["ast00002#0", "assistant", "text"],
		]);
		expect(byId(piEv, "ast00001#1")?.tool).toMatchObject({
			name: "bash",
			callId: "call_pi_1",
			summary: "Ran `ls` · exit 0",
		});
		expect(byId(piEv, "tr000001")?.text).toBe("README.md\nsrc");
		expect(byId(piEv, "cm000001")).toMatchObject({
			from: "claude@demo",
			text: "Are you done with src/auth yet?",
		});
		expect(byId(piEv, "ast00002#0")?.model).toBe("demo-model-1");
		const ompEv = parseFile("omp", OMP, true);
		expect(ompEv.map((e) => e.id)).toEqual([
			"usr000e1",
			"ast000e1#0",
			"tr0000e1",
			"ast000e2#0",
		]);
		expect(ompEv.map((e) => e.text).join("\n")).not.toContain(
			"Demo: serialize",
		);
		expect(byId(ompEv, "ast000e1#0")?.tool?.summary).toBe(
			"Edited src/auth/session.ts +1 −1",
		);
		const batch = JSON.stringify({
			type: "custom_message",
			customType: "async-result",
			id: "batch",
			content: "3 background jobs have completed.\nOutput details",
			details: {
				jobs: ["completed", "failed", "canceled"].map((status) => ({ status })),
			},
		});
		for (const h of ["omp", "pi"] as const)
			expect(support(h).parse(batch, newParseState())[0]).toMatchObject({
				notice: {
					status: "failed",
					summary: "3 background jobs finished · 1 failed · 1 cancelled",
				},
				text: "Output details",
			});
	});
});

describe("locate", () => {
	test("claude locates by folder, worktree fallback, and late file creation", () =>
		withTempDir("pulsar-locate-claude-", (dir) =>
			withEnv({ CLAUDE_CONFIG_DIR: dir }, async () => {
				const folder = join(dir, "projects", "-work-demo");
				mkdirSync(folder, { recursive: true });
				copyFileSync(CLAUDE, join(folder, "sess-1.jsonl"));
				const ref = {
					harness: "claude",
					sessionId: "sess-1",
					cwd: "/work/demo",
				};
				expect(await support("claude").locate(ref)).toEqual({
					kind: "file",
					path: join(folder, "sess-1.jsonl"),
				});
				expect(
					await support("claude").locate({ ...ref, sessionId: "nope" }),
				).toBeNull();
				expect(
					await support("claude").locate({ ...ref, sessionId: null }),
				).toBeNull();
				expect(
					await support("claude").locate({
						...ref,
						cwd: "/work/demo/.claude/worktrees/feature",
					}),
				).toEqual({ kind: "file", path: join(folder, "sess-1.jsonl") });
				const late = join(dir, "projects", "-work-late");
				mkdirSync(late, { recursive: true });
				expect(await claudeTranscript("/work/late", "sess-late")).toBeNull();
				copyFileSync(CLAUDE, join(late, "sess-late.jsonl"));
				expect(await claudeTranscript("/work/late", "sess-late")).toBe(
					join(late, "sess-late.jsonl"),
				);
			}),
		));

	test("codex locates rollouts and retries after miss window", () =>
		withTempDir("pulsar-locate-codex-", (dir) =>
			withEnv({ CODEX_HOME: dir }, async () => {
				const day = join(dir, "sessions", "2026", "11", "10");
				mkdirSync(day, { recursive: true });
				const name =
					"rollout-2026-11-10T11-00-00-0000bbbb-1111-4222-8333-444455556666.jsonl";
				copyFileSync(CODEX, join(day, name));
				expect(
					await support("codex").locate({
						harness: "codex",
						sessionId: "0000bbbb-1111-4222-8333-444455556666",
						cwd: "/work/demo",
					}),
				).toEqual({ kind: "file", path: join(day, name) });
				const saved = codexMissRetry.ms;
				codexMissRetry.ms = 50;
				try {
					const ref = {
						harness: "codex",
						sessionId: "0000cccc-1111-4222-8333-444455556666",
						cwd: "/work/demo",
					};
					expect(await support("codex").locate(ref)).toBeNull();
					const day2 = join(dir, "sessions", "2026", "11", "22");
					mkdirSync(day2, { recursive: true });
					const n2 = `rollout-2026-11-22T01-00-00-${ref.sessionId}.jsonl`;
					copyFileSync(CODEX, join(day2, n2));
					expect(await support("codex").locate(ref)).toBeNull();
					await Bun.sleep(60);
					expect(await support("codex").locate(ref)).toEqual({
						kind: "file",
						path: join(day2, n2),
					});
				} finally {
					codexMissRetry.ms = saved;
				}
			}),
		));

	test("pi/omp: session file selection, resumeKey, open files, cross-folder, and folder naming", () =>
		withTempDir("pulsar-locate-pi-", async (dir) => {
			const ompFolder = join(dir, ".omp", "agent", "sessions", "-tmp");
			const piFolder = join(dir, ".pi", "agent", "sessions", "--work-demo--");
			mkdirSync(join(ompFolder, "2026-11-20T04-03-57-433Z_01a1f720"), {
				recursive: true,
			});
			mkdirSync(piFolder, { recursive: true });
			const mine = join(ompFolder, "2026-11-20T04-03-57-433Z_01a1f720.jsonl");
			const newer = join(ompFolder, "2026-11-22T07-43-06-660Z_01a20235.jsonl");
			const sub = join(
				ompFolder,
				"2026-11-20T04-03-57-433Z_01a1f720",
				"0-Task.jsonl",
			);
			const ccc = join(piFolder, "2026-11-10T13-00-00-000Z_ccc.jsonl");
			for (const p of [mine, newer, sub, ccc]) writeFileSync(p, "");
			utimesSync(mine, 1000, 1000);
			utimesSync(newer, 2000, 2000);

			expect(await piSessionFile(".pi", "/work/demo", "ccc", dir)).toBe(ccc);
			expect(await piSessionFile(".pi", "/work/demo", null, dir)).toBe(ccc);
			expect(await piSessionFile(".omp", "/elsewhere", null, dir)).toBeNull();

			const ag = {
				harness: "omp",
				sessionId: null,
				cwd: join(dir, "tmp"),
				meta: { resumeKey: "omp:01a1f720" },
			};
			expect(hostSessionId(ag)).toBe("01a1f720");
			expect(await locatePiStyle("omp", ag, dir)).toEqual({
				kind: "file",
				path: mine,
				headerLine: true,
			});
			expect(
				await locatePiStyle(
					"omp",
					{ ...ag, meta: { resumeKey: "omp:01a20235" } },
					dir,
				),
			).toEqual({ kind: "file", path: newer, headerLine: true });
			expect(
				await locatePiStyle(
					"pi",
					{
						harness: "pi",
						sessionId: null,
						cwd: join(dir, "tmp"),
						meta: { resumeKey: "pi:01a1f720" },
					},
					dir,
				),
			).toEqual({ kind: "file", path: mine, headerLine: true });
			expect(
				await locatePiStyle(
					"pi",
					{ harness: "pi", sessionId: null, cwd: join(dir, "tmp"), meta: {} },
					dir,
				),
			).toBeNull();
			expect(
				await locatePiStyle(
					"pi",
					{ harness: "pi", sessionId: "ccc", cwd: "/work/demo/sub" },
					dir,
				),
			).toEqual({ kind: "file", path: ccc });

			const openFiles = async () => [
				sub,
				mine,
				"/usr/lib/dyld",
				join(dir, "notes.jsonl"),
			];
			expect(
				await locatePiStyle(
					"pi",
					{ harness: "pi", sessionId: null, cwd: join(dir, "tmp"), pid: 84724 },
					dir,
					openFiles,
				),
			).toEqual({ kind: "file", path: mine, headerLine: true });
			expect(
				await locatePiStyle(
					"omp",
					{ harness: "omp", sessionId: null, cwd: join(dir, "tmp"), pid: 1 },
					dir,
					async () => [],
				),
			).toEqual({ kind: "file", path: newer, headerLine: true, guess: true });

			const home = "/Users/me";
			expect(sessionFolderNames("/Users/me/tmp", home)).toEqual([
				"--Users-me-tmp--",
				"-tmp",
			]);
			expect(sessionFolderNames("/Users/me/Projects/pg_accel", home)).toEqual([
				"--Users-me-Projects-pg_accel--",
				"-Projects-pg_accel",
			]);
			expect(sessionFolderNames(home, home)).toEqual(["--Users-me--", "-"]);
			expect(
				sessionFolderNames("/Volumes/Silo/security-research", home),
			).toEqual(["--Volumes-Silo-security-research--"]);
			expect(sessionFolderNames("/Users/me/Projects/a.io", home)).toEqual([
				"--Users-me-Projects-a.io--",
				"--Users-me-Projects-a-io--",
				"-Projects-a.io",
				"-Projects-a-io",
			]);
			for (const id of ["claude", "codex", "pi", "omp", "opencode"])
				expect(driverFor(id)?.transcript).toBeDefined();
		}));

	test.each(["pi", "omp"] as const)(
		"%s activity appears in app rows for the exact session without transcript details",
		(harness) =>
			withTempDir(`pulsar-act-${harness}-`, (dir) =>
				withEnv({ HOME: dir }, async () => {
					const rig = createServiceRig({ prefix: `act-${harness}` });
					try {
						const cwd = join(dir, "tmp");
						const folder = join(
							dir,
							`.${harness}`,
							"agent",
							"sessions",
							"-tmp",
						);
						mkdirSync(folder, { recursive: true });
						const file = join(folder, "1_ours.jsonl");
						const msgLine = (message: unknown) =>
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
										arguments: { command: "private command" },
									},
								],
							}),
						);
						writeFileSync(
							join(folder, "2_other.jsonl"),
							msgLine({ role: "user", content: "private prompt" }),
						);
						const reg = (sessionId: string) =>
							rig.service.registry.upsert({
								...registration({ harness, sessionId, cwd, branch: null }),
								meta: {},
								registered: true,
							});
						let own = reg("ours");
						const missing = reg("missing");
						const pidOnly = rig.service.registry.upsert({
							...registration({
								harness,
								sessionId: null,
								pid: process.pid,
								cwd,
								branch: null,
							}),
							meta: { resumeKey: `${harness}:ours` },
							registered: true,
						});
						await rig.service.registry.refreshModels();
						expect([own.model, missing.model, pidOnly.model]).toEqual([
							"session-model",
							null,
							"session-model",
						]);
						rig.service.registry.setIdentity(pidOnly, {
							model: "new-selection",
						});
						await rig.service.registry.refreshModels();
						expect(pidOnly.model).toBe("new-selection");
						const row = (id: string) =>
							rig.service.app.agent({ kind: "terminal" }, id);
						await rig.service.registry.refreshActivity();
						expect((await row(own.id)).activity).toBe("Requested a command");
						expect((await row(missing.id)).activity).toBeNull();
						own = reg("ours");
						appendFileSync(
							file,
							msgLine({
								role: "toolResult",
								toolName: "bash",
								content: "private output",
							}),
						);
						await rig.service.registry.refreshActivity();
						expect((await row(own.id)).activity).toBe("Ran a command");
						rig.service.registry.setIdentity(own, {
							activity: "Reviewing the plan",
						});
						await rig.service.registry.refreshActivity();
						expect((await row(own.id)).activity).toBe("Reviewing the plan");
					} finally {
						rig.close();
					}
				}),
			),
	);

	test("omp backoff and live PID primary file preference", () =>
		withTempDir("pulsar-omp-loc-", (dir) =>
			withEnv({ HOME: dir }, async () => {
				const folder = join(
					dir,
					".omp",
					"agent",
					"sessions",
					"another-workspace",
				);
				mkdirSync(folder, { recursive: true });
				const ag = { harness: "omp", sessionId: "first", cwd: null };
				expect(await piStyleActivity(ag, 1_000)).toBeNull();
				writeFileSync(
					join(folder, "1_first.jsonl"),
					`${JSON.stringify({ type: "message", message: { role: "user" } })}\n`,
				);
				const open = async () => [join(folder, "1_first.jsonl")];
				expect(
					await locatePiStyle(
						"omp",
						{ ...ag, sessionId: "different", pid: 101 },
						dir,
						open,
						true,
					),
				).toBeNull();
				expect(
					await locatePiStyle(
						"omp",
						{ ...ag, sessionId: null, pid: 101 },
						dir,
						open,
						true,
					),
				).toMatchObject({ kind: "file", path: join(folder, "1_first.jsonl") });
				expect(await piStyleActivity(ag, 16_000)).toBeNull();
				expect(await piStyleActivity(ag, 61_000)).toBe("Received a prompt");
				ag.sessionId = "missing";
				expect(await piStyleActivity(ag, 62_000)).toBeNull();
				ag.sessionId = "first";
				expect(await piStyleActivity(ag, 62_001)).toBe("Received a prompt");

				const primary = join(dir, ".omp", "agent", "sessions", "-workspace");
				const nested = join(primary, "subagents");
				mkdirSync(nested, { recursive: true });
				const [current, old, child] = [
					join(primary, "2_current.jsonl"),
					join(primary, "1_old.jsonl"),
					join(nested, "3_child.jsonl"),
				];
				for (const p of [current, old, child]) writeFileSync(p, "");
				const a2 = {
					harness: "omp",
					sessionId: null,
					pid: 102,
					cwd: null,
					meta: { resumeKey: "omp:old" },
				};
				const held = async () => [current, current, child];
				expect(await locatePiStyle("omp", a2, dir, held, true)).toMatchObject({
					path: current,
				});
				expect(
					await locatePiStyle(
						"omp",
						{ ...a2, sessionId: "old" },
						dir,
						held,
						true,
					),
				).toMatchObject({ path: old });
				const ambiguous = async () => [current, old];
				expect(
					await locatePiStyle("omp", a2, dir, ambiguous, true),
				).toMatchObject({ path: old });
				expect(
					await locatePiStyle("omp", { ...a2, meta: {} }, dir, ambiguous, true),
				).toBeNull();
				expect(
					await locatePiStyle("omp", a2, dir, async () => [], true),
				).toMatchObject({ path: old });
				const noEv = { ...a2, cwd: join(dir, "workspace"), meta: {} };
				expect(
					await locatePiStyle("omp", noEv, dir, async () => []),
				).toMatchObject({ guess: true });
				expect(
					await locatePiStyle("omp", noEv, dir, async () => [], true),
				).toBeNull();
			}),
		));
});

function collector() {
	const events: TranscriptEvent[] = [];
	return {
		events,
		fn: (b: TranscriptEvent[]) => events.push(...b),
		wait: (n: number) => until(() => events.length >= n, 2000),
	};
}
const line = (id: string, text: string) => jsonl(piEntry("user", text, { id }));

describe("tailer", () => {
	let dir: string;
	let tailer: TranscriptTailer;
	const sources = new Map<string, ResolvedTranscript>();
	const fileSource = (
		path: string,
		harness = "pi",
		headerLine = false,
	): ResolvedTranscript => ({
		source: { kind: "file", path, ...(headerLine && { headerLine }) },
		parse: support(harness).parse,
		cwd: "/work/demo",
	});
	const make = (
		opts: Partial<ConstructorParameters<typeof TranscriptTailer>[0]> = {},
	) => {
		tailer?.close();
		tailer = new TranscriptTailer({
			resolve: (id) => sources.get(id) ?? null,
			pollMs: 20,
			...opts,
		});
		return tailer;
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pulsar-tailer-"));
		sources.clear();
	});
	afterEach(() => {
		tailer?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("pages whole file, backwards by cursor, rejects bad cursor, handles lines > pageBytes", async () => {
		const claudeFile = join(dir, "claude.jsonl");
		copyFileSync(CLAUDE, claudeFile);
		sources.set("c", fileSource(claudeFile, "claude"));
		expect((await make().read("c"))!.cursor).toBeNull();

		make({ pageBytes: 256, pageEvents: 3 });
		const pages: TranscriptPage[] = [];
		let cursor: string | null | undefined;
		do {
			const page = (await tailer.read("c", cursor))!;
			pages.push(page);
			cursor = page.cursor;
		} while (cursor && pages.length < 50);
		expect(pages.length).toBeGreaterThan(3);
		expect(
			dedupe(pages.reverse().flatMap((p) => p.events)).map((e) => e.id),
		).toEqual(parseFile("claude", CLAUDE).map((e) => e.id));
		await expect(tailer.read("c", "99999999")).rejects.toThrow(RangeError);
		await expect(tailer.read("c", "abc")).rejects.toThrow(RangeError);

		const longFile = join(dir, "long.jsonl");
		writeFileSync(
			longFile,
			line("b1", "first") +
				line("b2", "z".repeat(2000)) +
				line("b3", "w".repeat(2000)),
		);
		sources.set("p", fileSource(longFile));
		make({ pageBytes: 64, maxPageBytes: 128, pageEvents: 1 });
		const seen: string[] = [];
		cursor = undefined;
		for (let i = 0; i < 5; i++) {
			const page: NonNullable<Awaited<ReturnType<typeof tailer.read>>> =
				(await tailer.read("p", cursor))!;
			if (cursor) expect(Number(page.cursor ?? 0)).toBeLessThan(Number(cursor));
			seen.unshift(...page.events.map((e) => e.id));
			cursor = page.cursor;
			if (!cursor) break;
		}
		expect(seen).toEqual(["b1", "b2", "b3"]);
		expect(await tailer.read("missing")).toBeNull();
	});

	test("live append emits complete lines, pauses on partial MAX_READ record, and finds prior calls", async () => {
		const file = join(dir, "pi.jsonl");
		const lines = readFileSync(PI, "utf8").split("\n");
		const cut = lines.findIndex((l) => l.includes('"tr000001"'));
		writeFileSync(file, `${lines.slice(0, cut).join("\n")}\n`);
		sources.set("p", fileSource(file));
		make({ pollMs: 60_000 });
		const c = collector();
		const off = tailer.subscribe("p", c.fn);
		await tailer.ready("p");
		appendFileSync(file, `${lines[cut]}\n`);
		await c.wait(2);
		expect(c.events[0]?.tool?.summary).toBe("Ran `ls` · exit 0");

		c.events.length = 0;
		const next = line("live1", "hello");
		appendFileSync(file, next.slice(0, 20));
		await tailer.poke("p");
		expect(c.events).toHaveLength(0);
		appendFileSync(
			file,
			next.slice(20) + line("large", "x".repeat(MAX_READ)).trimEnd(),
		);
		await tailer.poke("p");
		expect(c.events.map((e) => e.id)).toEqual(["live1"]);
		appendFileSync(file, `\n${line("following", "hello")}`);
		await tailer.poke("p");
		await c.wait(3);
		expect(c.events.map((e) => e.id)).toEqual(["live1", "large", "following"]);
		off();
	});

	test("unsubscribing during resolve discards; ref-counted watchers share subscriptions", async () => {
		const file = join(dir, "pi.jsonl");
		copyFileSync(PI, file);
		const pending = Promise.withResolvers<ResolvedTranscript>();
		make({ resolve: () => pending.promise });
		const off = tailer.subscribe("p", () => {});
		const ready = tailer.ready("p");
		off();
		let parsed = false;
		pending.resolve({
			...fileSource(file),
			parse: () => {
				parsed = true;
				return [];
			},
		});
		await ready;
		expect(parsed).toBe(false);
		expect(tailer.watching).toBe(0);

		sources.set("p", fileSource(file));
		make();
		const a = collector();
		const b = collector();
		const offA = tailer.subscribe("p", a.fn);
		await tailer.ready("p");
		const offB = tailer.subscribe("p", b.fn);
		await tailer.ready("p");
		expect([tailer.watching, tailer.subscribers("p")]).toEqual([1, 2]);
		appendFileSync(file, line("s1", "shared"));
		await Promise.all([a.wait(1), b.wait(1)]);
		offA();
		offA();
		expect(tailer.subscribers("p")).toBe(1);
		offB();
		expect(tailer.watching).toBe(0);
	});

	test("truncation, removal/recreation, slow subscriber overflow, and file switch emit gap", async () => {
		const file = join(dir, "pi.jsonl");
		copyFileSync(PI, file);
		sources.set("p", fileSource(file));
		make({ pollMs: 60_000, queueLimit: 3 });
		const batches: TranscriptEvent[][] = [];
		let release: () => void = () => {};
		const held = new Promise<void>((r) => (release = r));
		const off = tailer.subscribe("p", (batch) => {
			batches.push(batch);
			return batches.length === 1 ? held : undefined;
		});
		await tailer.ready("p");
		appendFileSync(file, line("q0", "first"));
		await until(() => batches.length === 1, 2000);
		appendFileSync(
			file,
			Array.from({ length: 10 }, (_, i) => line(`q${i + 1}`, `n${i + 1}`)).join(
				"",
			),
		);
		await tailer.poke("p");
		await Bun.sleep(60);
		appendFileSync(file, line("q11", "after"));
		await tailer.poke("p");
		release();
		await until(() => batches.flat().some((e) => e.id === "q11"), 2000);
		const after = batches.slice(1).flat();
		expect(after[0]).toMatchObject({ kind: "system", text: "gap" });
		expect(after.map((e) => e.id)).not.toContain("q1");
		off();

		make({ pollMs: 60_000, resolveMs: 25 });
		const c = collector();
		tailer.subscribe("p", c.fn);
		await tailer.ready("p");
		truncateSync(file, 0);
		writeFileSync(file, line("n1", "new start"));
		await tailer.poke("p");
		await c.wait(2);
		expect(c.events.map((e) => (e.kind === "system" ? "gap" : e.id))).toEqual([
			"gap",
			"n1",
		]);

		c.events.length = 0;
		rmSync(file);
		await tailer.poke("p");
		writeFileSync(file, line("n2", "replacement"));
		await tailer.poke("p");
		await c.wait(2);
		expect(c.events.map((e) => (e.kind === "system" ? "gap" : e.id))).toEqual([
			"gap",
			"n2",
		]);

		const second = join(dir, "second.jsonl");
		writeFileSync(second, line("b0", "history"));
		c.events.length = 0;
		sources.set("p", fileSource(second));
		await Bun.sleep(35);
		await tailer.poke("p");
		await until(() => c.events.some((e) => e.id.startsWith("gap:")), 2000);
		appendFileSync(second, line("b1", "live"));
		await until(() => c.events.some((e) => e.id === "b1"), 2000);
		expect((await tailer.read("p"))!.events.map((e) => e.id)).toEqual([
			"b0",
			"b1",
		]);
	});

	test("omp rewritten title ignored, late-appearing file, guess ignored, and miss keeps following", async () => {
		const ompFile = join(dir, "omp.jsonl");
		copyFileSync(OMP, ompFile);
		sources.set("o", fileSource(ompFile, "omp", true));
		make();
		expect((await tailer.read("o"))!.events[0]!.id).toBe("usr000e1");
		const c = collector();
		tailer.subscribe("o", c.fn);
		await tailer.ready("o");
		const first = readFileSync(ompFile, "utf8").split("\n")[0]!;
		const fake = JSON.stringify({
			type: "message",
			id: "title-x",
			message: { role: "user", content: "title" },
		});
		const fd = openSync(ompFile, "r+");
		writeSync(
			fd,
			`${fake.slice(0, -1)},"p":"${" ".repeat(first.length - fake.length - 7)}"}`,
			0,
			"utf8",
		);
		closeSync(fd);
		appendFileSync(ompFile, line("omp-live", "after"));
		await c.wait(1);
		expect(c.events.map((e) => e.id)).toEqual(["omp-live"]);
		expect((await tailer.read("o"))!.events.map((e) => e.id)).not.toContain(
			"title-x",
		);

		const later = join(dir, "later.jsonl");
		const other = join(dir, "other.jsonl");
		writeFileSync(other, line("o1", "other"));
		sources.set("p", fileSource(later));
		make({ resolveMs: 20 });
		const c2 = collector();
		tailer.subscribe("p", c2.fn);
		await tailer.ready("p");
		writeFileSync(later, line("l1", "one"));
		await c2.wait(1);
		sources.set("p", {
			...fileSource(other),
			source: { kind: "file", path: other, guess: true },
		});
		await Bun.sleep(60);
		sources.delete("p");
		await Bun.sleep(60);
		appendFileSync(later, line("l2", "two"));
		await c2.wait(2);
		expect(c2.events.map((e) => e.id)).toEqual(["l1", "l2"]);
	});

	test("poll sources: ready waits for initial page, pages pass through, and live emits diffs", async () => {
		const started = Promise.withResolvers<void>();
		const firstPage = Promise.withResolvers<TranscriptPage>();
		sources.set("oc", {
			source: {
				kind: "poll",
				fetch: () => {
					started.resolve();
					return firstPage.promise;
				},
			},
			parse: () => [],
		});
		make();
		const c = collector();
		tailer.subscribe("oc", c.fn);
		let ready = false;
		const attached = tailer.ready("oc").then(() => (ready = true));
		await started.promise;
		await new Promise<void>((r) => setImmediate(r));
		expect(ready).toBe(false);
		firstPage.resolve({
			events: [
				{ id: "old", ts: 1, role: "user", kind: "text", text: "history" },
			],
			cursor: null,
		});
		await attached;
		expect(ready).toBe(true);
		expect(c.events).toHaveLength(0);

		let current: TranscriptEvent[] = [
			{ id: "o1", ts: 1, role: "user", kind: "text", text: "hi" },
		];
		sources.set("oc2", {
			source: {
				kind: "poll",
				intervalMs: 20,
				fetch: async (cursor) =>
					cursor
						? { events: [], cursor: null }
						: { events: current, cursor: "c1" },
			},
			parse: () => [],
		});
		expect((await tailer.read("oc2"))?.cursor).toBe("c1");
		expect((await tailer.read("oc2", "c1"))?.events).toEqual([]);
		const c2 = collector();
		tailer.subscribe("oc2", c2.fn);
		await tailer.ready("oc2");
		current = [
			...current,
			{ id: "o2", ts: 2, role: "assistant", kind: "text", text: "partial" },
		];
		await c2.wait(1);
		current = [
			current[0]!,
			{
				id: "o2",
				ts: 2,
				role: "assistant",
				kind: "text",
				text: "partial, done",
			},
		];
		await c2.wait(2);
		expect(c2.events.map((e) => [e.id, e.text])).toEqual([
			["o2", "partial"],
			["o2", "partial, done"],
		]);
	});
});

describe("service transcripts", () => {
	let rig: ReturnType<typeof createServiceRig>;
	let file: string;
	let miss = false;
	let guess: string | undefined;

	const fakeCaller = (
		principal: Principal,
	): {
		caller: Caller;
		events: Array<{ event: string; data: unknown }>;
		close: () => void;
	} => {
		const ac = new AbortController();
		const events: Array<{ event: string; data: unknown }> = [];
		return {
			caller: {
				principal,
				closed: ac.signal,
				emit: (event, data) => events.push({ event, data }),
			},
			events,
			close: () => ac.abort(),
		};
	};
	const add = (sessionId: string) => rig.seedAgent({ sessionId });

	beforeEach(() => {
		miss = false;
		guess = undefined;
		rig = createServiceRig({
			prefix: "svc-tx",
			tempDir: true,
			db: ":memory:",
			service: {
				transcripts: {
					pollMs: 20,
					resolve: (a: Agent) =>
						!miss && a.sessionId === "with-log"
							? {
									source: { kind: "file", path: guess ?? file, guess: !!guess },
									parse: support("pi").parse,
								}
							: null,
				},
			},
		});
		file = join(rig.dir!, "pi.jsonl");
		copyFileSync(PI, file);
	});
	afterEach(() => rig.close());

	test("page, subscribe, follow, ACLs, folder guess, and transient miss", async () => {
		const { service } = rig;
		const agent = add("with-log");
		const other = add("no-log");
		expect((await service.transcripts.page(other.id)).missing).toBe(
			"not_found",
		);
		await expect(service.transcripts.page("pi:nobody")).rejects.toMatchObject({
			code: "not_found",
		});
		await expect(
			service.transcripts.page(agent.id, "not-a-cursor"),
		).rejects.toMatchObject({ code: "bad_cursor" });

		const self = fakeCaller({ kind: "agent", agentId: agent.id });
		expect(
			(
				(await service.handle(self.caller, "transcript.read", {
					agent: agent.id,
				})) as TranscriptPage
			).events.length,
		).toBeGreaterThan(0);
		await expect(
			service.handle(
				fakeCaller({ kind: "agent", agentId: other.id }).caller,
				"transcript.read",
				{ agent: agent.id },
			),
		).rejects.toMatchObject({ code: "forbidden" });
		await service.handle(
			fakeCaller({ kind: "human", login: "me", node: "phone" }).caller,
			"transcript.read",
			{ agent: agent.id },
		);
		await expect(
			service.handle(
				fakeCaller({ kind: "peer", machineId: "m2", node: "b" }).caller,
				"transcript.read",
				{ agent: agent.id },
			),
		).rejects.toMatchObject({ code: "forbidden" });

		const op = fakeCaller({ kind: "terminal" });
		await service.handle(op.caller, "transcript.read", {
			agent: agent.id,
			follow: true,
		});
		await service.handle(op.caller, "transcript.read", {
			agent: agent.id,
			follow: true,
		});
		expect(service.transcripts.tailer.subscribers(agent.id)).toBe(1);
		const stamp = await service.transcripts.stamp(agent.id);
		guess = join(rig.dir!, "other.jsonl");
		writeFileSync(guess, line("other", "another"));
		expect(await service.transcripts.source(agent.id)).toMatchObject({
			path: file,
		});
		expect(await service.transcripts.stamp(agent.id)).toBe(stamp);
		miss = true;
		expect((await service.transcripts.page(agent.id)).available).toBe(true);
		appendFileSync(file, line("f1", "followed"));
		await until(() => op.events.length === 1, 2000);
		expect(op.events[0]).toMatchObject({
			event: "transcript",
			data: { agent: agent.id, events: [{ id: "f1" }] },
		});
		op.close();
		expect(service.transcripts.tailer.watching).toBe(0);
		expect((await service.transcripts.page(agent.id)).available).toBe(false);
		miss = false;
		expect(await service.transcripts.source(agent.id)).toMatchObject({
			path: guess,
		});
	});

	test("saved session links survive restart and process-based hosts archive conversations", async () => {
		const original = add("with-log");
		const principal = { kind: "terminal" } as const;
		const closed = add("closed-before-shutdown");
		rig.service.registry.markGone(closed);
		rig.service.stop();
		const svc2 = new PulsarService({
			store: rig.store,
			scan: false,
			machine: "t",
			transcripts: {
				resolve: (a) =>
					a.sessionId === original.sessionId
						? {
								source: { kind: "file", path: file },
								parse: support("pi").parse,
							}
						: null,
			},
		});
		try {
			rig.store.db
				.prepare(
					"INSERT INTO usage_hourly (hour,harness,model,project,session,input,output,records) VALUES (?,?,?,?,?,?,?,?)",
				)
				.run(1, "pi", "fixture-model", "demo", original.sessionId, 12, 7, 1);
			rig.store.db
				.prepare(
					"INSERT INTO usage_files (path,harness,session,model,last_at) VALUES (?,?,?,?,?)",
				)
				.run(file, "pi", original.sessionId, "fixture-model", 1);
			expect(
				svc2.app.savedSessions(principal, "WITH-LOG").items.map((x) => x.id),
			).toContain(original.id);
			expect(svc2.app.savedSessions(principal, "%").items).toEqual([]);
			const usage = {
				agent: original.id,
				model: "fixture-model",
				tokens: { input: 12, output: 7, records: 1 },
				context: null,
			};
			await expect(
				svc2.agentUsage("pi:nobody", principal),
			).rejects.toMatchObject({ code: "not_found" });
			for (const id of [
				original.id,
				`${rig.store.machineId()}/${original.id}`,
			]) {
				expect(await svc2.app.agent(principal, id)).toMatchObject({
					id: original.id,
					archived: true,
					model: "fixture-model",
					state: "offline",
					canStop: false,
					wake: "refuses",
					pid: null,
				});
				await expect(svc2.agentUsage(id, principal)).resolves.toMatchObject(
					usage,
				);
				expect(
					(await svc2.transcripts.page(id)).events.map((e) => e.id),
				).toContain("cm000001");
			}
			const sibling = svc2.registry.upsert({
				harness: "pi",
				sessionId: "second-session",
				pid: null,
				cwd: "/work/demo",
				project: "demo",
				branch: "main",
				tags: [],
				meta: {},
				registered: false,
			});
			expect(
				(await svc2.app.agent(principal, original.id)).openSessions,
			).toEqual([{ id: sibling.id, name: sibling.name }]);
			svc2.registry.upsert({
				harness: "pi",
				sessionId: "with-log",
				pid: null,
				cwd: "/work/demo",
				project: "demo",
				branch: "main",
				tags: [],
				meta: {},
				registered: false,
			});
			expect(
				svc2.app.savedSessions(principal, "").items.map((s) => s.id),
			).toEqual([closed.id]);
			expect(
				(await svc2.app.agent(principal, original.id)).archived,
			).toBeUndefined();
		} finally {
			svc2.stop();
		}
	});

	test("process-based hosts archive conversations and exclude active ones", async () => {
		const principal = { kind: "terminal" } as const;
		for (const harness of ["pi", "omp"]) {
			const row = (key: string) =>
				rig.service.registry.upsert({
					harness,
					sessionId: null,
					pid: process.pid,
					cwd: "/work/demo",
					project: "demo",
					branch: null,
					tags: [],
					meta: {
						resumeKey: key,
						...(harness === "omp" && { ompVerifiedKey: key }),
					},
					registered: true,
				});
			const first = row(`${harness}:first`);
			await rig.service.app.agent(principal, first.id);
			expect(rig.service.app.savedSessions(principal, harness).items).toEqual(
				[],
			);
			const next = row(`${harness}:second`);
			expect(
				rig.service.app
					.savedSessions(principal, harness)
					.items.map((x) => x.id),
			).toEqual([`${harness}:first`]);
			rig.service.registry.markGone(next);
			await expect(
				rig.service.app.agent(principal, `${harness}:first`),
			).resolves.toMatchObject({
				id: `${harness}:first`,
				archived: true,
				pid: null,
			});
			await expect(
				rig.service.app.agent(principal, next.id),
			).resolves.toMatchObject({
				id: next.id,
				sessionId: "second",
				archived: true,
			});
		}
	});
});

describe("why there is no transcript & host detection", () => {
	test.each([
		{ harness: "opencode", sessionId: "ses_1", want: "not_found", sub: false },
		{ harness: "cursor", sessionId: null, want: "unsupported", sub: false },
		{ harness: "codex", sessionId: null, want: "no_session", sub: false },
		{ harness: "claude", sessionId: null, want: "no_session", sub: false },
		{ harness: "codex", sessionId: "t1", want: "not_found", sub: false },
		{ harness: "pi", sessionId: null, want: "not_found", sub: false },
		{ harness: "omp", sessionId: null, want: "not_found", sub: false },
		{ harness: "opencode", sessionId: "ses_1", want: "not_found", sub: true },
		{ harness: "claude", sessionId: "s", want: "not_found", sub: true },
	])(
		"missing reason $harness ($sessionId, sub=$sub) -> $want",
		({ harness, sessionId, want, sub }) => {
			const agent = {
				harness,
				sessionId,
				cwd: "/work/demo",
				meta: {},
			} as unknown as Agent;
			expect(sub ? subagentMissing(agent) : driverMissing(agent)).toBe(want);
		},
	);

	test("remote page missing reasons and host detection", async () => {
		const pages: unknown[] = [
			{ events: [], cursor: null, available: false },
			{ events: [], cursor: null, available: false, missing: "unsupported" },
			{ events: [], cursor: null, available: false, missing: "?" },
			{ events: [], cursor: null, available: true },
		];
		const reader = new RemoteTranscriptReader({
			act: async () => ({ page: pages.shift() }),
		} as unknown as ConstructorParameters<typeof RemoteTranscriptReader>[0]);
		expect((await reader.page("m1/pi:pid:1", null)).missing).toBe("not_found");
		expect((await reader.page("m1/opencode:x", null)).missing).toBe(
			"unsupported",
		);
		expect((await reader.page("m1/pi:pid:1", null)).missing).toBe("not_found");
		expect(await reader.page("m1/pi:pid:1", null)).toEqual({
			events: [],
			cursor: null,
			available: true,
		});
		const failing = new RemoteTranscriptReader({
			act: async () => {
				throw new RpcError("unreachable", "m1 is unreachable");
			},
		} as unknown as ConstructorParameters<typeof RemoteTranscriptReader>[0]);
		await expect(failing.page("m1/pi:pid:1", null)).rejects.toMatchObject({
			code: "unreachable",
		});

		expect(isOmpHost("bun /$bunfs/root/omp-darwin-arm64")).toBe(true);
		expect(isOmpHost("/usr/local/bin/compose")).toBe(false);
		expect(
			extensionHostFor(
				"/Users/me/.bun/bin/omp omp bun /$bunfs/root/omp-darwin-arm64 --resume",
			)?.id,
		).toBe("omp");
		expect(
			extensionHostFor("/usr/local/bin/node /x/node_modules/@oh-my-pi/cli.js")
				?.id,
		).toBe("omp");
		expect(
			extensionHostFor(
				"/opt/homebrew/bin/node node /opt/homebrew/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js",
			)?.id,
		).toBe("pi");
		expect(extensionHostFor("/usr/local/bin/pi pi")?.id).toBe("pi");
	});
});
