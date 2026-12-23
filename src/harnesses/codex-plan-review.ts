import { setTimeout as delay } from "node:timers/promises";
import { sha256hex } from "../canonical.ts";
import { capture, panePid, sendKeys } from "../tmux.ts";
import type { Agent } from "../types.ts";
import { paneOf } from "./pane.ts";
import { stripAnsi } from "./screens.ts";
import type { ServerPrompt, ServerReply } from "./types.ts";

const CHOICES = [
	{ id: "approve", label: "Yes, implement this plan", approves: true },
	{
		id: "clear-context",
		label: "Yes, clear context and implement",
		approves: true,
	},
	{ id: "revise", label: "No, stay in Plan mode", approves: false },
] as const;

export interface CodexPlan {
	turnId: string;
	itemId: string;
	text: string;
}

export function codexPlanIn(text: string): CodexPlan | null {
	let plan: CodexPlan | null = null;
	let complete = false;
	let planMode: boolean | undefined;
	for (const line of text.split("\n")) {
		if (
			!/"(?:item_completed|task_started|task_complete|turn_aborted|user_message|thread_settings_applied)"/.test(
				line,
			)
		)
			continue;
		let event: {
			type?: string;
			payload?: {
				type?: string;
				turn_id?: string;
				collaboration_mode_kind?: string;
				thread_settings?: { collaboration_mode?: { mode?: string } };
				item?: { type?: string; id?: string; text?: string };
			};
		};
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		const p = event?.payload;
		if (event?.type !== "event_msg" || !p) continue;
		switch (p.type) {
			case "task_started":
				planMode = p.collaboration_mode_kind === "plan";
				plan = null;
				complete = false;
				break;
			case "user_message":
			case "turn_aborted":
				plan = null;
				complete = false;
				break;
			case "thread_settings_applied": {
				const mode = p.thread_settings?.collaboration_mode?.mode;
				if (mode) planMode = mode === "plan";
				break;
			}
			case "item_completed":
				if (
					planMode !== false &&
					p.item?.type === "Plan" &&
					typeof p.turn_id === "string" &&
					typeof p.item.id === "string" &&
					typeof p.item.text === "string" &&
					p.item.text.trim()
				) {
					plan = { turnId: p.turn_id, itemId: p.item.id, text: p.item.text };
					complete = false;
				}
				break;
			case "task_complete":
				complete = !!plan && p.turn_id === plan.turnId;
				break;
		}
	}
	return complete && planMode !== false ? plan : null;
}

type PlanChoice = (typeof CHOICES)[number];
type PlanKey = "1" | "2" | "3";

export function codexPlanPicker(
	screen: string,
): Map<PlanChoice, PlanKey> | null {
	const lines = stripAnsi(screen).trimEnd().split("\n");
	const title = lines.findLastIndex(
		(line) => line.trim() === "Implement this plan?",
	);
	if (title < 0 || lines.at(-1)?.trim() !== "enter select · esc back")
		return null;
	const view = lines.slice(title + 1, -1);
	const choices = new Map<PlanChoice, PlanKey>();
	let selected = 0;
	for (const line of view) {
		const row = /^(› | {2})([1-3])\. (.*)$/.exec(line);
		if (!row) continue;
		const choice = CHOICES.find(
			({ label }) => row[3] === label || row[3]!.startsWith(`${label} `),
		);
		if (!choice || choices.has(choice) || +row[2]! !== choices.size + 1)
			return null;
		choices.set(choice, row[2] as PlanKey);
		if (row[1] === "› ") selected++;
	}
	const expected = CHOICES.filter((choice) => choices.has(choice));
	return selected === 1 &&
		expected.at(-1)?.id === "revise" &&
		[...choices.keys()].every((choice, i) => choice === expected[i])
		? choices
		: null;
}

function pickerFor(screen: string, plan: CodexPlan) {
	const picker = codexPlanPicker(screen);
	if (!picker) return null;
	const transcript = screen.slice(
		0,
		screen.lastIndexOf("Implement this plan?"),
	);
	const normalize = (value: string) =>
		stripAnsi(value)
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, "");
	const visible = normalize(transcript);
	const excerpts = plan.text
		.split("\n")
		.map(normalize)
		.filter((line) => line.length >= 12)
		.slice(-5);
	return excerpts.some((excerpt) => visible.includes(excerpt.slice(-60))) ||
		(excerpts.length === 0 &&
			!!normalize(plan.text) &&
			visible.includes(normalize(plan.text)))
		? picker
		: null;
}

export interface CodexPlanTerminalTarget {
	id: string;
	read(): Promise<string | null>;
	key(key: PlanKey, expectedScreen: string): Promise<boolean>;
}

export async function codexTmuxPlanTarget(
	agent: Agent,
): Promise<CodexPlanTerminalTarget | null> {
	const pane = await paneOf(agent);
	const pid = pane ? await panePid(pane) : null;
	if (!pane || !pid) return null;
	return {
		id: `tmux:${pane}:${pid}`,
		read: () => capture(pane),
		async key(key, expectedScreen) {
			if ((await capture(pane)) !== expectedScreen) return false;
			return (await sendKeys(pane, { keys: [key] }, { rootPid: pid })).ok;
		},
	};
}

type PlanTarget = { agent: Agent; id: string };

export class CodexPlanReview {
	private readonly readPlan: (threadId: string) => Promise<CodexPlan | null>;
	private readonly terminal: (
		agent: Agent,
	) => Promise<CodexPlanTerminalTarget | null>;

	constructor(
		readPlan: (threadId: string) => Promise<CodexPlan | null>,
		terminal = codexTmuxPlanTarget,
	) {
		this.readPlan = readPlan;
		this.terminal = terminal;
	}

	async pending(agent: Agent, plan: CodexPlan): Promise<ServerPrompt | null> {
		if (!agent.sessionId) return null;
		const target = await this.terminal(agent);
		if (!target) return null;
		const screen = await target.read();
		const picker = screen && pickerFor(screen, plan);
		if (!picker) return null;
		return {
			key: planKey(plan, picker, target.id),
			sessionId: agent.sessionId,
			kind: "plan",
			tool: "plan_review",
			input: {},
			prompt: {
				kind: "plan",
				plan: plan.text,
				planFile: null,
				choices: [...picker.keys()],
			},
			sessionRules: null,
			data: { agent, id: target.id } satisfies PlanTarget,
		};
	}

	async reply(prompt: ServerPrompt, reply: ServerReply): Promise<boolean> {
		const target = prompt.data as PlanTarget | undefined;
		const answer = reply.answer;
		if (
			!target ||
			answer?.kind !== "plan" ||
			prompt.prompt?.kind !== "plan" ||
			!prompt.prompt.choices.some((choice) => choice.id === answer.choice) ||
			target.agent.sessionId !== prompt.sessionId
		)
			return false;
		const terminal = await this.terminal(target.agent);
		if (terminal?.id !== target.id) return false;
		const plan = await this.readPlan(prompt.sessionId);
		if (!plan) return false;
		const screen = await terminal.read();
		const picker = screen && pickerFor(screen, plan);
		if (!picker || !screen || planKey(plan, picker, terminal.id) !== prompt.key)
			return false;
		const selected = [...picker.keys()].find(
			(choice) => choice.id === answer.choice,
		);
		const key = selected && picker.get(selected);
		if (!key || !(await terminal.key(key, screen))) return false;
		return confirmDismissed(terminal);
	}
}

function planKey(
	plan: CodexPlan,
	picker: NonNullable<ReturnType<typeof codexPlanPicker>>,
	targetId: string,
): string {
	const choices = [...picker.keys()].map((choice) => choice.id);
	return `plan:${plan.turnId}:${plan.itemId}:${sha256hex(JSON.stringify([plan.text, choices, targetId]))}`;
}

async function confirmDismissed(
	terminal: CodexPlanTerminalTarget,
): Promise<boolean> {
	for (const pause of [0, 30, 60, 120, 240]) {
		if (pause) await delay(pause);
		const screen = await terminal.read();
		if (screen && !screen.includes("Implement this plan?")) return true;
	}
	return false;
}
