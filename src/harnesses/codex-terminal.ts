import { setTimeout as delay } from "node:timers/promises";
import { capture, sendKeys, writablePanePid } from "../tmux.ts";
import type { Agent } from "../types.ts";
import { tailAsync } from "../util.ts";
import { codexThreadIds } from "./codex-ident.ts";
import { paneOf } from "./pane.ts";
import type { ServerPrompt, ServerReply } from "./types.ts";

export type TerminalCommand = {
	id: string;
	turnId: string;
	command: string;
	reason: string;
	cwd: string;
};

// A rollout records ordinary commands too. Only consider a single outstanding
// escalation in the current turn, and require a matching live picker below.
export function terminalCommandIn(text: string): TerminalCommand | null {
	const pending = new Map<string, TerminalCommand | null>();
	let turnId = "";
	let cwd = "";
	for (const line of text.split("\n")) {
		if (!/turn_context|call_id|turn_aborted|task_(started|complete)/.test(line))
			continue;
		try {
			const { type, payload: p } = JSON.parse(line);
			if (
				type === "event_msg" &&
				["turn_aborted", "task_complete", "task_started"].includes(p.type)
			) {
				pending.clear();
				cwd = "";
			}
			if (type === "turn_context" && typeof p.cwd === "string") {
				cwd = p.cwd;
				turnId = typeof p.turn_id === "string" ? p.turn_id : "";
			}
			const id = p.call_id;
			if (!cwd || typeof id !== "string" || !id) continue;
			if (p.type === "function_call_output" || p.type === "exec_command_end")
				pending.delete(id);
			if (
				type !== "response_item" ||
				p.type !== "function_call" ||
				p.name !== "exec_command"
			)
				continue;
			if (pending.has(id)) return null;
			pending.set(id, null);
			if (!turnId) continue;
			const args = JSON.parse(p.arguments);
			const command = args.cmd,
				reason = args.justification;
			if (
				args.sandbox_permissions !== "require_escalated" ||
				typeof command !== "string" ||
				!command ||
				typeof reason !== "string" ||
				!reason ||
				[command, reason].some((s) => s.trim() !== s || /\p{C}/u.test(s)) ||
				(args.workdir != null && typeof args.workdir !== "string") ||
				args.additional_permissions != null
			)
				continue;
			pending.set(id, {
				id,
				turnId,
				command,
				reason,
				cwd: args.workdir ?? cwd,
			});
		} catch {}
	}
	return pending.size === 1 ? [...pending.values()][0]! : null;
}

const PROMPT = "Would you like to run the following command?";

export function matchesCommand(
	screen: string,
	command: string,
	reason: string,
) {
	const lines = screen
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const start = lines.lastIndexOf(PROMPT);
	if (start < 0) return false;
	const [environment, why, cmd, yes, ...choices] = lines.slice(start + 1);
	if (
		environment !== "Environment: local" ||
		why !== `Reason: ${reason}` ||
		cmd !== `$ ${command}` ||
		yes !== "› 1. Yes, proceed (y)"
	)
		return false;
	if (
		choices.length === 3 &&
		/^2\. Yes, and don't ask again for commands that start with .+ \(p\)$/.test(
			choices[0]!,
		)
	)
		choices.shift();
	return (
		choices.length === 2 &&
		/^[23]\. No, and tell Codex what to do differently \(esc\)$/.test(
			choices[0]!,
		) &&
		choices[1] === "Press enter to confirm or esc to cancel"
	);
}

type Target = { terminal: string; pid: number };
export async function terminalTarget(agent: Agent): Promise<Target | null> {
	if (!agent.pid || !agent.sessionId || agent.meta.subagentOf) return null;
	const terminal = await paneOf(agent);
	if (!terminal) return null;
	const target = { terminal, pid: agent.pid };
	return (await ownsThread(target, agent.sessionId)) ? target : null;
}

async function ownsThread(target: Target, session: string) {
	if ((await writablePanePid(target.terminal)) !== target.pid) return false;
	const ids = await codexThreadIds(target.pid, null);
	return ids.length === 1 && ids[0] === session;
}

async function active(
	target: Target,
	session: string,
	command: string,
	reason: string,
) {
	if (!(await ownsThread(target, session))) return false;
	const screen = await capture(target.terminal);
	return !!screen && matchesCommand(screen, command, reason);
}

export async function terminalPermission(
	agent: Agent,
	call: TerminalCommand,
): Promise<ServerPrompt | null> {
	if (!agent.sessionId) return null;
	const data = await terminalTarget(agent);
	if (!data) return null;
	const { command, reason, cwd } = call;
	const screen = await capture(data.terminal);
	if (!screen || !matchesCommand(screen, command, reason)) return null;
	return {
		sessionId: agent.sessionId,
		key: call.id,
		kind: "permission",
		tool: "exec",
		input: {
			command,
			reason,
			cwd,
			onDeny: "Cancel the command and interrupt the turn",
		},
		prompt: null,
		sessionRules: null,
		data: { ...data, turnId: call.turnId },
	};
}

export function commandResult(
	text: string,
	session: string,
	turn: string,
	id: string,
) {
	for (const line of text.split("\n")) {
		if (!line.includes("CommandExecution")) continue;
		try {
			const { type, payload } = JSON.parse(line);
			const item = payload.item;
			if (
				type !== "event_msg" ||
				payload.type !== "item_completed" ||
				payload.thread_id !== session ||
				payload.turn_id !== turn ||
				item?.type !== "CommandExecution" ||
				item.id !== id
			)
				continue;
			if (item.status === "declined") return "deny";
			if (item.process_id && ["completed", "failed"].includes(item.status))
				return "allow-once";
		} catch {}
	}
	return null;
}

export async function replyTerminal(
	p: ServerPrompt,
	r: ServerReply,
	rollout: (id: string) => Promise<string | null>,
) {
	const data = p.data as Target & { turnId: string };
	const { command, reason } = p.input;
	if (
		typeof command !== "string" ||
		typeof reason !== "string" ||
		(r.decision !== "allow-once" && r.decision !== "deny")
	)
		return false;
	const file = await rollout(p.sessionId);
	if (!file) return false;
	const read = () => tailAsync(file, 256 * 1024);
	if (!(await active(data, p.sessionId, command, reason))) return false;
	const call = terminalCommandIn(await read());
	if (
		!call ||
		call.id !== p.key ||
		call.turnId !== data.turnId ||
		call.command !== command ||
		call.reason !== reason ||
		call.cwd !== p.input.cwd
	)
		return false;
	// Never submit Enter or a persistent grant to a terminal.
	const key = r.decision === "allow-once" ? "y" : "Escape";
	if (
		!(await sendKeys(data.terminal, { keys: [key] }, { rootPid: data.pid })).ok
	)
		return false;
	for (const ms of [40, 100, 250, 500, 1000, 2000]) {
		await delay(ms);
		const outcome = commandResult(
			await read(),
			p.sessionId,
			data.turnId,
			p.key,
		);
		if (outcome) return outcome === r.decision;
	}
	if (r.decision !== "allow-once") return false;
	// Codex reports a command only when it ends. If the prompt closed and the turn
	// still waits for this call, the command runs.
	const screen = await capture(data.terminal);
	return (
		!!screen &&
		!screen.includes(PROMPT) &&
		(await ownsThread(data, p.sessionId)) &&
		terminalCommandIn(await read())?.id === p.key
	);
}
