import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	antigravityPendingPermission,
	antigravityStepStatus,
	antigravityTerminalWait,
	polledAntigravityPermission,
} from "../src/harnesses/antigravity-dialog.ts";
import {
	antigravityPendingTerminalPermissions,
	matchesAntigravityPrompt,
	replyAntigravityTerminal,
} from "../src/harnesses/antigravity-terminal.ts";
import { PulsarService } from "../src/service/index.ts";
import { ServerInteractions } from "../src/service/server-interactions.ts";
import { withReadOnlyDb } from "../src/sqlite.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { agentRecord } from "./subagent-fixtures.ts";

const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");

const SESSION = "11111111-1111-4111-8111-111111111111";
const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

const varint = (v: number): number[] => {
	const b: number[] = [];
	while (v >= 128) {
		b.push((v % 128) | 128);
		v = Math.floor(v / 128);
	}
	return [...b, v];
};
const emb = (field: number, bytes: number[]) => [
	...varint(field * 8 + 2),
	...varint(bytes.length),
	...bytes,
];
const str = (f: number, v: string) => emb(f, [...Buffer.from(v)]);

function step132Payload(opts: {
	status: number;
	callId: string;
	toolName: string;
	argsJson: string;
	actions: Array<{ action: string; target: string }>;
	questions?: string[];
}) {
	const desc = [
		...str(1, opts.callId),
		...str(2, opts.toolName),
		...str(3, opts.argsJson),
	];
	const pending: number[] = [];
	for (const a of opts.actions)
		pending.push(
			...emb(21, emb(1, [...str(1, a.action), ...str(2, a.target)])),
		);
	for (const q of opts.questions ?? [])
		pending.push(...emb(22, emb(1, str(1, q))));
	return Uint8Array.from([
		8,
		...varint(132),
		32,
		...varint(opts.status),
		...emb(5, emb(4, desc)),
		...emb(56, pending),
	]);
}

function makeConvDb(dir: string, sessionId = SESSION) {
	mkdirSync(dir, { recursive: true });
	const db = new DatabaseSync(join(dir, `${sessionId}.db`));
	db.exec(
		"PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)",
	);
	db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(sessionId);
	return db;
}

const RULE = "─".repeat(80);
const COMMAND_SCREEN = `Command
${RULE}

Requesting permission for:
   echo pulsar-probe

Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with 'echo'
  3. Yes, and always allow for commands that start with 'echo' (Persist to settings.json)
  4. No, cancel

  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
⚙ agy · proj · ⚠ confirm
Orchestrator (Neon) · ctx ░········· 4.6% (17k/1M) · quota 63% (3d13h) · sandbox off
`;

const WRITE_SCREEN = `Create file
${RULE}

/private/tmp/agy-probe-outside.txt  +1
  1  +  world

Allow creation of this file?
> 1. Yes, allow creation
  2. No, deny creation

  ↑/↓ Navigate · f full diff
⚙ agy · proj · ⚠ confirm
Orchestrator (Neon) · ctx ▒········· 5.2% (19k/1M) · quota 62% (3d13h) · sandbox off
`;

describe("native Antigravity terminal approvals", () => {
	test("polling opens the database only after a write", async () => {
		const dir = join(tmpdir(), `pulsar-agy-poll-${Date.now()}`);
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const db = makeConvDb(dir);
		cleanups.push(() => db.close());
		let opens = 0;
		let busy = false;
		const poll = () =>
			polledAntigravityPermission(SESSION, dir, (session, folder, none, fn) => {
				opens++;
				if (busy) throw new Error("database is locked");
				return withReadOnlyDb(join(folder, `${session}.db`), fn) ?? none;
			});
		const step = (idx: number, status: number) =>
			db
				.prepare("INSERT OR REPLACE INTO steps VALUES (?, 132, ?, 0, NULL, ?)")
				.run(
					idx,
					status,
					step132Payload({
						status,
						callId: `call-${idx}`,
						toolName: "run_command",
						argsJson: "{}",
						actions: [{ action: "command", target: "echo hi" }],
					}),
				);
		expect(await poll()).toBeNull();
		for (let i = 0; i < 5; i++) await poll();
		expect(opens).toBe(1);

		// Written to the WAL only: the main file does not change.
		step(1, 9);
		expect((await poll())?.callId).toBe("call-1");
		expect((await poll())?.callId).toBe("call-1");
		expect(opens).toBe(2);

		// After a checkpoint the WAL starts again from its beginning.
		db.exec("PRAGMA wal_checkpoint(RESTART)");
		await poll();
		step(1, 3);
		expect(await poll()).toBeNull();
		step(2, 9);
		busy = true;
		expect(await poll()).toBeNull();
		busy = false;
		// The failed read is not kept, although nothing was written since.
		expect((await poll())?.callId).toBe("call-2");
	});

	test("parses SQLite pending permissions, ignores questions, and tracks status transitions", () => {
		const dir = join(tmpdir(), `pulsar-agy-term-${Date.now()}`);
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const db = makeConvDb(dir);
		cleanups.push(() => db.close());
		const ins = db.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?, ?)");

		ins.run(
			1,
			132,
			9,
			null,
			step132Payload({
				status: 9,
				callId: "call_q",
				toolName: "ask_question",
				argsJson: "{}",
				actions: [],
				questions: ["Pick color"],
			}),
		);
		expect(antigravityPendingPermission(SESSION, dir)).toBeNull();
		expect(antigravityTerminalWait(SESSION, dir)).toBe("Pick color");

		ins.run(
			2,
			132,
			9,
			null,
			step132Payload({
				status: 9,
				callId: "call_mcp",
				toolName: "call_mcp_tool",
				argsJson: JSON.stringify({
					ServerName: "github",
					ToolName: "create_issue",
					Arguments: { title: "Bug" },
				}),
				actions: [{ action: "mcp", target: "github/create_issue" }],
			}),
		);
		expect(antigravityPendingPermission(SESSION, dir)).toEqual({
			step: 2,
			callId: "call_mcp",
			toolName: "mcp__github__create_issue",
			args: { title: "Bug" },
			actions: [{ action: "mcp", target: "github/create_issue" }],
		});
		expect(antigravityStepStatus(SESSION, 2, dir)).toBe(9);

		db.prepare("UPDATE steps SET status = 3 WHERE idx = 2").run();
		expect(antigravityStepStatus(SESSION, 2, dir)).toBe(3);
		expect(antigravityPendingPermission(SESSION, dir)).toBeNull();
	});

	test("matches live command and file creation TUI screens and rejects ambiguities", () => {
		const cmdPending = {
			step: 2,
			callId: "call_1",
			toolName: "run_command",
			args: { CommandLine: "echo pulsar-probe" },
			actions: [{ action: "command", target: "echo pulsar-probe" }],
		};
		expect(matchesAntigravityPrompt(COMMAND_SCREEN, cmdPending)).toEqual({
			allowKey: "1",
			denyKey: "4",
		});
		expect(
			matchesAntigravityPrompt(
				COMMAND_SCREEN.replace("echo pulsar-probe", "echo other"),
				cmdPending,
			),
		).toBeNull();
		expect(
			matchesAntigravityPrompt(
				COMMAND_SCREEN.replace("> 1. Yes", "  1. Yes").replace(
					"  2. Yes",
					"> 2. Yes",
				),
				cmdPending,
			),
		).toBeNull();
		expect(
			matchesAntigravityPrompt(
				`${COMMAND_SCREEN}\n${RULE}\n> \n${RULE}\n`,
				cmdPending,
			),
		).toBeNull();

		const filePending = {
			step: 16,
			callId: "call_2",
			toolName: "write_file",
			args: { Path: "/tmp/agy-probe-outside.txt", Content: "world" },
			actions: [
				{ action: "write_file", target: "/private/tmp/agy-probe-outside.txt" },
			],
		};
		expect(matchesAntigravityPrompt(WRITE_SCREEN, filePending)).toEqual({
			allowKey: "1",
			denyKey: "2",
		});
		expect(
			matchesAntigravityPrompt(
				WRITE_SCREEN.replace(
					"/private/tmp/agy-probe-outside.txt",
					"/tmp/other",
				),
				filePending,
			),
		).toBeNull();
	});

	test("sends allow-once and deny keystrokes, confirms SQLite transition, and refuses allow-session", async () => {
		const pending = {
			step: 5,
			callId: "call_cmd",
			toolName: "run_command",
			args: { CommandLine: "echo pulsar-probe" },
			actions: [{ action: "command", target: "echo pulsar-probe" }],
		};
		const agent: Agent = agentRecord({
			id: `antigravity:${SESSION}`,
			harness: "antigravity",
			sessionId: SESSION,
			pid: 4242,
			cwd: "/work/repo",
			meta: { tmux: "%9" },
		});

		const prompts = await antigravityPendingTerminalPermissions([agent], {
			pendingPermission: () => pending,
			target: async () => ({ terminal: "%9", pid: 4242 }),
			captureScreen: async () => COMMAND_SCREEN,
		});
		expect(prompts).toHaveLength(1);
		const prompt = prompts[0]!;
		expect(prompt).toMatchObject({
			key: "agy-term:5:call_cmd",
			kind: "permission",
			tool: "run_command",
			sessionRules: null,
		});

		expect(
			await replyAntigravityTerminal(
				prompt,
				{ decision: "allow-session", answer: null, note: null },
				{},
			),
		).toBe(false);

		const sent: string[] = [];
		let status = 9;
		const okAllow = await replyAntigravityTerminal(
			prompt,
			{ decision: "allow-once", answer: null, note: null },
			{
				pendingPermission: () => (status === 9 ? pending : null),
				stepStatus: () => status,
				writablePid: async () => 4242,
				sessionOfPid: async () => SESSION,
				captureScreen: async () => COMMAND_SCREEN,
				sendKey: async (_t, key) => {
					sent.push(key);
					status = 3;
					return true;
				},
				pause: async () => {},
			},
		);
		expect([okAllow, sent]).toEqual([true, ["1"]]);

		status = 9;
		const denied: string[] = [];
		const okDeny = await replyAntigravityTerminal(
			prompt,
			{ decision: "deny", answer: null, note: null },
			{
				pendingPermission: () => (status === 9 ? pending : null),
				stepStatus: () => status,
				writablePid: async () => 4242,
				sessionOfPid: async () => SESSION,
				captureScreen: async () => COMMAND_SCREEN,
				sendKey: async (_t, key) => {
					denied.push(key);
					status = 7;
					return true;
				},
				pause: async () => {},
			},
		);
		expect([okDeny, denied]).toEqual([true, ["4"]]);

		const wrongScreen = await replyAntigravityTerminal(
			prompt,
			{ decision: "allow-once", answer: null, note: null },
			{
				pendingPermission: () => pending,
				stepStatus: () => 9,
				writablePid: async () => 4242,
				sessionOfPid: async () => SESSION,
				captureScreen: async () =>
					COMMAND_SCREEN.replace("echo pulsar-probe", "rm -rf /"),
				sendKey: async () => true,
				pause: async () => {},
			},
		);
		expect(wrongScreen).toBe(false);
	});

	test("ServerInteractions opens approval card for live SQLite + tmux prompt and closes when answered in CLI", async () => {
		const dir = join(tmpdir(), `pulsar-agy-si-${Date.now()}`);
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const convs = join(dir, "conversations");
		const db = makeConvDb(convs);
		cleanups.push(() => db.close());
		db.prepare("INSERT INTO steps VALUES (?, ?, ?, 0, ?, ?)").run(
			10,
			132,
			9,
			null,
			step132Payload({
				status: 9,
				callId: "call_si",
				toolName: "run_command",
				argsJson: JSON.stringify({ CommandLine: "echo pulsar-probe" }),
				actions: [{ action: "command", target: "echo pulsar-probe" }],
			}),
		);

		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "test-box",
			approvals: { probe: () => null, answerable: () => true },
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});
		const agent = service.registry.upsert({
			harness: "antigravity",
			sessionId: SESSION,
			pid: 4242,
			cwd: "/work/repo",
			project: "repo",
			branch: "main",
			tags: [],
			meta: { tmux: "%9" },
			registered: true,
			status: "busy",
		});

		const source = {
			intervalMs: 1500,
			pending: (agents: Agent[]) =>
				antigravityPendingTerminalPermissions(agents, {
					pendingPermission: (s) => antigravityPendingPermission(s, convs),
					target: async (a) => ({ terminal: "%9", pid: a.pid! }),
					captureScreen: async () => COMMAND_SCREEN,
				}),
			reply: () => Promise.resolve(false),
		};

		const si = new ServerInteractions({
			registry: service.registry,
			approvals: service.approvals,
		});
		cleanups.push(() => si.stop());
		await si.poll("antigravity", source);
		expect(service.approvals.pendingFor(agent.id).map((p) => p.tool)).toEqual([
			"run_command",
		]);
		expect(service.registry.needingYou().map((a) => a.id)).toEqual([agent.id]);

		// Simulate the user answering directly in the CLI: SQLite leaves status 9.
		db.prepare("UPDATE steps SET status = 3 WHERE idx = 10").run();
		await si.poll("antigravity", source);
		expect(service.approvals.pendingFor(agent.id)).toEqual([]);
		expect(service.registry.needingYou()).toEqual([]);
	});
});
