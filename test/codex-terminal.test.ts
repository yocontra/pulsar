import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { codexPendingIn } from "../src/harnesses/codex-interactions.ts";
import {
	commandResult,
	matchesCommand,
	replyTerminal,
	terminalCommandIn,
} from "../src/harnesses/codex-terminal.ts";
import type { ServerPrompt, ServerReply } from "../src/harnesses/types.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const command = "printf verified > approval-result.txt";
const reason = "Write an isolated test marker?";
const screen = `  Would you like to run the following command?

  Environment: local
  Reason: ${reason}

  $ ${command}

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`${command}\` (p)
  3. No, and tell Codex what to do differently (esc)
  Press enter to confirm or esc to cancel
`;

test("Codex terminal requires the exact visible command, environment, choices and reason", () => {
	expect(matchesCommand(screen, command, reason)).toBe(true);
	for (const changed of [
		screen.replace("verified", "other"),
		screen.replace("local", "remote"),
		screen.replace("marker", "other"),
		screen.replace("›", " "),
		`${screen}› new input`,
		screen.replace("(y)", "(p)"),
	])
		expect(matchesCommand(changed, command, reason)).toBe(false);
});

test("terminal approval must be an unambiguous unresolved escalation in this turn", () => {
	const row = (type: string, payload: unknown) =>
		`${JSON.stringify({ type, payload })}\n`;
	const context = row("turn_context", { cwd: "/tmp", turn_id: "turn" });
	const call = row("response_item", {
		type: "function_call",
		name: "exec_command",
		call_id: "a",
		arguments: JSON.stringify({
			cmd: command,
			justification: reason,
			sandbox_permissions: "require_escalated",
		}),
	});
	const live = context + call;
	expect(terminalCommandIn(live)).toEqual({
		id: "a",
		turnId: "turn",
		command,
		reason,
		cwd: "/tmp",
	});
	for (const text of [
		call,
		live + call,
		live + call.replace('"a"', '"b"'),
		live +
			call.replace('"a"', '"b"').replace("require_escalated", "use_default"),
		live.replace("require_escalated", "use_default"),
		live + row("response_item", { type: "function_call_output", call_id: "a" }),
	])
		expect(terminalCommandIn(text)).toBeNull();
	const legacy = row("event_msg", {
		type: "exec_approval_request",
		call_id: "a",
		turnId: "turn",
		command,
	});
	expect(codexPendingIn(legacy)).toHaveLength(1);
	for (const type of ["turn_aborted", "task_complete", "task_started"]) {
		const ended = live + legacy + row("event_msg", { type });
		expect(terminalCommandIn(ended)).toBeNull();
		expect(codexPendingIn(ended)).toEqual([]);
	}
});

test("terminal confirmation requires the same thread, turn, call and decision", () => {
	const result = (status: string) =>
		JSON.stringify({
			type: "event_msg",
			payload: {
				type: "item_completed",
				thread_id: "session",
				turn_id: "turn",
				item: { type: "CommandExecution", id: "call", status, process_id: "1" },
			},
		});
	expect(commandResult(result("completed"), "session", "turn", "call")).toBe(
		"allow-once",
	);
	expect(commandResult(result("declined"), "session", "turn", "call")).toBe(
		"deny",
	);
	for (const text of [
		"",
		result("interrupted"),
		result("completed").replace("session", "other"),
		result("completed").replace('"turn"', '"other"'),
		result("completed").replace("call", "other"),
	])
		expect(commandResult(text, "session", "turn", "call")).toBeNull();
});

test.skipIf(process.platform === "win32")(
	"an approved command that still runs is confirmed when its prompt closes",
	() =>
		withTempDir("codex-terminal-", async (dir) => {
			const id = "019b0000-0000-7000-8000-000000000001";
			const rollout = join(dir, `rollout-2026-12-31T00-00-00-${id}.jsonl`);
			const row = (type: string, payload: unknown) =>
				`${JSON.stringify({ type, payload })}\n`;
			const pending =
				row("session_meta", { id, cwd: dir }) +
				row("turn_context", { cwd: dir, turn_id: "turn" }) +
				row("response_item", {
					type: "function_call",
					name: "exec_command",
					call_id: "call",
					arguments: JSON.stringify({
						cmd: command,
						justification: reason,
						sandbox_permissions: "require_escalated",
					}),
				});
			const aborted = row("event_msg", {
				type: "turn_aborted",
				turn_id: "turn",
			});
			// The key press replaces the screen, and can also end the turn.
			await writeFile(
				join(dir, "tmux"),
				`#!/bin/sh
case "$*" in
  *display-message*pane_pid*) echo "${process.pid} 0 0 0" ;;
  *capture-pane*) cat "${dir}/screen" ;;
  *if-shell*) cp "${dir}/next-screen" "${dir}/screen"; cat "${dir}/next-rows" >> "${rollout}" ;;
esac
`,
				{ mode: 0o755 },
			);
			await writeFile(
				join(dir, "lsof"),
				`#!/bin/sh\necho 'p${process.pid}\nn${rollout}'\n`,
				{ mode: 0o755 },
			);
			const reply = async (nextScreen: string, rows = "") => {
				await writeFile(rollout, pending);
				await writeFile(join(dir, "screen"), screen);
				await writeFile(join(dir, "next-screen"), nextScreen);
				await writeFile(join(dir, "next-rows"), rows);
				return replyTerminal(
					{
						sessionId: id,
						key: "call",
						kind: "permission",
						tool: "exec",
						input: { command, reason, cwd: dir },
						prompt: null,
						sessionRules: null,
						data: { terminal: "%7", pid: process.pid, turnId: "turn" },
					} as unknown as ServerPrompt,
					{ decision: "allow-once" } as ServerReply,
					async () => rollout,
				);
			};
			await withEnv(
				{ PATH: `${dir}${delimiter}${process.env.PATH}` },
				async () => {
					expect(await reply("• Running the build\n")).toBe(true);
					expect(await reply("• Stopped\n", aborted)).toBe(false);
					expect(await reply(screen)).toBe(false);
				},
			);
		}),
	30_000,
);
