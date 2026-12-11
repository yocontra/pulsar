import type { InteractionPrompt } from "../http/wire.ts";
import { cleanPrompt } from "../service/interactions.ts";
import type { Agent } from "../types.ts";
import { statAsync, tailAsync } from "../util.ts";
import { type CodexPlan, codexPlanIn } from "./codex-plan-review.ts";
import { type TerminalCommand, terminalCommandIn } from "./codex-terminal.ts";
import type { ServerPrompt } from "./types.ts";

interface Line {
	type?: string;
	payload?: {
		type?: string;
		name?: string;
		arguments?: string;
		call_id?: string;
		command?: unknown;
		reason?: string;
	};
}

export function codexPendingIn(
	text: string,
): Omit<ServerPrompt, "sessionId">[] {
	const calls = new Map<string, Omit<ServerPrompt, "sessionId">>();
	const done = new Set<string>();
	for (const raw of text.split("\n")) {
		if (
			!raw.includes("call_id") &&
			!raw.includes("turn_aborted") &&
			!raw.includes("task_complete") &&
			!raw.includes("task_started")
		)
			continue;
		let l: Line;
		try {
			l = JSON.parse(raw);
		} catch {
			continue;
		}
		const p = l.payload;
		if (
			l.type === "event_msg" &&
			["turn_aborted", "task_complete", "task_started"].includes(p?.type ?? "")
		) {
			calls.clear();
			done.clear();
			continue;
		}
		const id = p?.call_id;
		if (!p || !id) continue;
		if (
			p.type === "function_call_output" ||
			p.type === "custom_tool_call_output" ||
			p.type === "exec_command_end" ||
			p.type === "patch_apply_end"
		) {
			done.add(id);
			continue;
		}
		if (p.type === "function_call" && p.name === "request_user_input") {
			const prompt = questionPrompt(p.arguments);
			if (prompt)
				calls.set(id, {
					key: id,
					kind: "question",
					tool: "request_user_input",
					input: {},
					prompt,
					sessionRules: null,
					readOnly: true,
				});
		} else if (
			l.type === "event_msg" &&
			(p.type === "exec_approval_request" ||
				p.type === "apply_patch_approval_request")
		) {
			let command: string | undefined;
			if (Array.isArray(p.command)) command = p.command.map(String).join(" ");
			else if (typeof p.command === "string") command = p.command;
			calls.set(id, {
				key: id,
				kind: "permission",
				tool: p.type === "exec_approval_request" ? "exec" : "apply_patch",
				input: {
					...(command ? { command } : {}),
					...(p.reason ? { reason: p.reason } : {}),
				},
				prompt: null,
				sessionRules: null,
				readOnly: true,
			});
		}
	}
	return [...calls.values()].filter((c) => !done.has(c.key));
}

function questionPrompt(args: string | undefined): InteractionPrompt | null {
	let a: { questions?: unknown };
	try {
		a = JSON.parse(args ?? "");
	} catch {
		return null;
	}
	return codexQuestions(a.questions);
}

export function codexQuestions(questions: unknown): InteractionPrompt | null {
	const list = Array.isArray(questions)
		? (questions as Record<string, unknown>[])
		: [];
	return cleanPrompt({
		kind: "question",
		questions: list.map((q, i) => ({
			id: q.id ?? `q${i}`,
			question: q.question,
			header: q.header,
			multiSelect: false,
			options: Array.isArray(q.options) ? q.options : [],
			allowOther: q.isOther === true,
			secret: q.isSecret === true,
		})),
	});
}

const TAIL_BYTES = 256 * 1024;

const pendingCache = new Map<
	string,
	{
		size: number;
		mtimeMs: number;
		pending: Omit<ServerPrompt, "sessionId">[];
		plan: CodexPlan | null;
		command: TerminalCommand | null;
	}
>();

export const codexReadStats = { bytes: 0 };

async function codexPendingFile(file: string) {
	const st = await statAsync(file);
	if (!st) return null;
	let hit = pendingCache.get(file);
	if (!hit || hit.size !== st.size || hit.mtimeMs !== st.mtimeMs) {
		const text = await tailAsync(file, TAIL_BYTES);
		codexReadStats.bytes += Buffer.byteLength(text);
		hit = {
			size: st.size,
			mtimeMs: st.mtimeMs,
			pending: codexPendingIn(text),
			plan: codexPlanIn(text),
			command: terminalCommandIn(text),
		};
		pendingCache.set(file, hit);
	}
	return hit;
}

export async function codexPendingPlan(
	file: string | null,
): Promise<CodexPlan | null> {
	return file ? ((await codexPendingFile(file))?.plan ?? null) : null;
}

export async function codexPending(
	agents: Agent[],
	rollout: (threadId: string) => Promise<string | null>,
	review?: (agent: Agent, plan: CodexPlan) => Promise<ServerPrompt | null>,
	command?: (
		agent: Agent,
		call: TerminalCommand,
	) => Promise<ServerPrompt | null>,
): Promise<ServerPrompt[]> {
	const out: ServerPrompt[] = [];
	const seen = new Set<string>();
	for (const a of agents) {
		if (!a.sessionId || a.status === "gone") continue;
		const file = await rollout(a.sessionId);
		if (!file) continue;
		const hit = await codexPendingFile(file);
		if (!hit) continue;
		seen.add(file);
		const terminal =
			hit.command && command && !a.meta?.subagentOf
				? await command(a, hit.command)
				: null;
		if (terminal) out.push(terminal);
		for (const p of hit.pending)
			if (p.key !== terminal?.key) out.push({ ...p, sessionId: a.sessionId });
		if (hit.plan && review && !a.meta?.subagentOf) {
			const prompt = await review(a, hit.plan);
			if (prompt) out.push(prompt);
		}
	}
	for (const file of pendingCache.keys())
		if (!seen.has(file)) pendingCache.delete(file);
	return out;
}
