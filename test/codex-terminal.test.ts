import { expect, test } from "bun:test";
import { codexPendingIn } from "../src/harnesses/codex-interactions.ts";
import {
	commandResult,
	matchesCommand,
	terminalCommandIn,
} from "../src/harnesses/codex-terminal.ts";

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
