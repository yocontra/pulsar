import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { sha256hex } from "../canonical.ts";
import {
	capture,
	sendKeys,
	type TmuxOptions,
	writablePanePid,
} from "../tmux.ts";
import type { Agent } from "../types.ts";
import {
	type AntigravityPendingAction,
	type AntigravityPendingPermission,
	antigravityPendingPermission,
	antigravityStepStatus,
	polledAntigravityPermission,
} from "./antigravity-dialog.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityProcess,
} from "./antigravity-ident.ts";
import { antigravityPane, withAntigravityPane } from "./antigravity-pane.ts";
import { stripAnsi } from "./screens.ts";
import type { ServerPrompt, ServerReply } from "./types.ts";

export interface AntigravityScreenMatch {
	allowKey: string;
	denyKey: string;
}

export interface AntigravityTerminalTarget {
	terminal: string;
	pid: number;
}

export interface AntigravityTerminalData {
	terminal: string;
	pid: number;
	step: number;
	callId: string | null;
	actions: AntigravityPendingAction[];
	agentId: string;
}

export interface AntigravityTerminalDeps {
	pendingPermission?: (session: string) => AntigravityPendingPermission | null;
	stepStatus?: (session: string, idx: number) => number | null;
	target?: (agent: Agent) => Promise<AntigravityTerminalTarget | null>;
	captureScreen?: (terminal: string) => Promise<string | null>;
	writablePid?: (terminal: string) => Promise<number | null>;
	sessionOfPid?: (pid: number) => Promise<string | null>;
	sendKey?: (
		terminal: string,
		key: string,
		rootPid: number,
	) => Promise<boolean>;
	pause?: (ms: number) => Promise<void>;
	home?: string;
}

const RULE = /^─{20,}\s*$/;
const HINT = /^\s*↑\/↓ Navigate\b/;
const OPTION = /^([ >])\s*(\d+)\.\s+(.+)$/;
const REPLY_POLL_MS = [40, 100, 250, 500, 1000, 2000];

const normWs = (text: string) => text.replace(/\s+/g, " ").trim();
const normCompact = (text: string) => text.replace(/\s+/g, "");

function targetCandidates(target: string, home: string): string[] {
	const list = [target];
	if (home && target.startsWith(`${home}/`))
		list.push(`~${target.slice(home.length)}`);
	return list;
}

function matchesCommandBody(
	bodyLines: string[],
	actions: AntigravityPendingAction[],
): boolean {
	const headerIdx = bodyLines.findIndex(
		(l) => l.trim() === "Requesting permission for:",
	);
	const cmdLines = headerIdx >= 0 ? bodyLines.slice(headerIdx + 1) : bodyLines;
	const displayedWs = normWs(cmdLines.join(" "));
	const displayedCompact = normCompact(cmdLines.join(""));
	if (!displayedWs) return false;
	if (actions.length === 1) {
		const target = actions[0]!.target;
		const targetWs = normWs(target);
		const targetCompact = normCompact(target);
		if (displayedWs === targetWs || displayedCompact === targetCompact)
			return true;
		if (
			displayedWs.endsWith("...") &&
			targetWs.startsWith(displayedWs.slice(0, -3).trim())
		)
			return true;
		return (
			displayedCompact.endsWith("...") &&
			targetCompact.startsWith(displayedCompact.slice(0, -3))
		);
	}
	return actions.every(
		(a) =>
			displayedWs.includes(normWs(a.target)) ||
			displayedCompact.includes(normCompact(a.target)),
	);
}

function matchesTargetBody(
	bodyLines: string[],
	actions: AntigravityPendingAction[],
	home: string,
): boolean {
	if (!bodyLines.some((l) => l.trim())) return false;
	if (actions.every((a) => a.action === "command"))
		return matchesCommandBody(bodyLines, actions);
	const bodyWs = normWs(bodyLines.join(" "));
	const bodyCompact = normCompact(bodyLines.join(""));
	return actions.every((a) =>
		targetCandidates(a.target, home).some(
			(cand) =>
				bodyWs.includes(normWs(cand)) ||
				bodyCompact.includes(normCompact(cand)),
		),
	);
}

export function matchesAntigravityPrompt(
	screen: string,
	pending: AntigravityPendingPermission,
	home = homedir(),
): AntigravityScreenMatch | null {
	if (!pending.actions.length) return null;
	const rawLines = stripAnsi(screen).replace(/\r/g, "").split("\n");
	while (rawLines.length && !rawLines.at(-1)!.trim()) rawLines.pop();
	let hintIdx = -1;
	for (let i = rawLines.length - 1, nonEmpty = 0; i >= 0 && nonEmpty < 6; i--) {
		const trimmed = rawLines[i]!.trim();
		if (!trimmed) continue;
		if (HINT.test(rawLines[i]!)) {
			hintIdx = i;
			break;
		}
		if (/^>(\s|$)/.test(trimmed) || RULE.test(trimmed)) return null;
		nonEmpty++;
	}
	if (hintIdx < 0) return null;

	let optEnd = hintIdx - 1;
	while (optEnd >= 0 && !rawLines[optEnd]!.trim()) optEnd--;
	if (optEnd < 0) return null;

	const parsed: Array<{ selected: boolean; num: number; text: string }> = [];
	let optStart = optEnd;
	while (optStart >= 0) {
		const m = OPTION.exec(rawLines[optStart]!);
		if (!m) break;
		parsed.unshift({
			selected: m[1] === ">",
			num: Number(m[2]),
			text: m[3]!.trim(),
		});
		optStart--;
	}
	if (parsed.length < 2 || parsed.length > 6) return null;
	if (!parsed.every((o, i) => o.num === i + 1)) return null;
	const first = parsed[0]!;
	const last = parsed.at(-1)!;
	if (!first.selected || parsed.slice(1).some((o) => o.selected)) return null;
	if (!/^Yes\b/i.test(first.text) || !/^No\b/i.test(last.text)) return null;

	let questionIdx = optStart;
	if (questionIdx >= 0 && !rawLines[questionIdx]!.trim()) questionIdx--;
	if (questionIdx < 0 || !rawLines[questionIdx]!.trim().endsWith("?"))
		return null;

	let ruleIdx = -1;
	for (let i = questionIdx - 1; i >= 0 && questionIdx - i <= 40; i--) {
		if (RULE.test(rawLines[i]!)) {
			ruleIdx = i;
			break;
		}
	}
	if (ruleIdx < 0) return null;

	const bodyLines = rawLines.slice(ruleIdx + 1, questionIdx);
	if (!matchesTargetBody(bodyLines, pending.actions, home)) return null;

	return {
		allowKey: "1",
		denyKey: String(last.num),
	};
}

export async function antigravityTerminalTarget(
	agent: Agent,
	opts: TmuxOptions = {},
): Promise<AntigravityTerminalTarget | null> {
	const terminal = await antigravityPane(agent, opts);
	if (!terminal || !agent.pid) return null;
	if ((await writablePanePid(terminal, opts)) !== agent.pid) return null;
	return { terminal, pid: agent.pid };
}

function sameActions(
	a: AntigravityPendingAction[],
	b: AntigravityPendingAction[],
): boolean {
	return (
		a.length === b.length &&
		a.every((x, i) => x.action === b[i]!.action && x.target === b[i]!.target)
	);
}

export async function antigravityPendingTerminalPermissions(
	agents: Agent[],
	deps: AntigravityTerminalDeps = {},
): Promise<ServerPrompt[]> {
	const pendingPermission =
		deps.pendingPermission ?? ((s) => polledAntigravityPermission(s));
	const resolveTarget = deps.target ?? ((a) => antigravityTerminalTarget(a));
	const readScreen = deps.captureScreen ?? ((t) => capture(t));
	const out: ServerPrompt[] = [];

	for (const agent of agents) {
		if (
			agent.meta.subagentOf ||
			agent.meta.acp === "1" ||
			agent.status === "gone" ||
			!agent.pid ||
			!agent.sessionId ||
			!ANTIGRAVITY_SESSION_ID.test(agent.sessionId)
		)
			continue;
		const pending = await pendingPermission(agent.sessionId);
		if (!pending) continue;
		const target = await resolveTarget(agent).catch(() => null);
		if (!target) continue;
		const screen = await readScreen(target.terminal).catch(() => null);
		if (!screen || !matchesAntigravityPrompt(screen, pending, deps.home))
			continue;
		const keySuffix =
			pending.callId ?? sha256hex(JSON.stringify(pending.actions));
		out.push({
			key: `agy-term:${pending.step}:${keySuffix}`,
			sessionId: agent.sessionId,
			kind: "permission",
			tool: pending.toolName,
			input: {
				...pending.args,
				...(agent.cwd && !pending.args.Cwd ? { Cwd: agent.cwd } : {}),
				onDeny: "Decline the permission in the Antigravity CLI",
			},
			prompt: null,
			sessionRules: null,
			data: {
				terminal: target.terminal,
				pid: target.pid,
				step: pending.step,
				callId: pending.callId,
				actions: pending.actions,
				agentId: agent.id,
			} satisfies AntigravityTerminalData,
		});
	}
	return out;
}

export async function replyAntigravityTerminal(
	prompt: ServerPrompt,
	reply: ServerReply,
	deps: AntigravityTerminalDeps = {},
): Promise<boolean> {
	const data = prompt.data as AntigravityTerminalData | undefined;
	if (
		!data ||
		typeof data.terminal !== "string" ||
		!Number.isSafeInteger(data.pid) ||
		!Number.isSafeInteger(data.step) ||
		!Array.isArray(data.actions) ||
		typeof data.agentId !== "string" ||
		(reply.decision !== "allow-once" && reply.decision !== "deny")
	)
		return false;

	const pendingPermission =
		deps.pendingPermission ?? ((s) => antigravityPendingPermission(s));
	const stepStatus =
		deps.stepStatus ?? ((s, idx) => antigravityStepStatus(s, idx));
	const checkWritablePid = deps.writablePid ?? ((t) => writablePanePid(t));
	const sessionOfPid =
		deps.sessionOfPid ??
		(async (pid) => (await antigravityProcess(pid)).sessionId);
	const readScreen = deps.captureScreen ?? ((t) => capture(t));
	const sendKey =
		deps.sendKey ??
		(async (terminal, key, rootPid) =>
			(await sendKeys(terminal, { keys: [key] }, { rootPid })).ok);
	const pause = deps.pause ?? ((ms) => delay(ms));

	return withAntigravityPane(data.agentId, async () => {
		if ((await checkWritablePid(data.terminal).catch(() => null)) !== data.pid)
			return false;
		if ((await sessionOfPid(data.pid).catch(() => null)) !== prompt.sessionId)
			return false;
		const pending = pendingPermission(prompt.sessionId);
		if (
			!pending ||
			pending.step !== data.step ||
			pending.callId !== data.callId ||
			!sameActions(pending.actions, data.actions)
		)
			return false;
		const screen = await readScreen(data.terminal).catch(() => null);
		const match =
			screen && matchesAntigravityPrompt(screen, pending, deps.home);
		if (!match) return false;

		const key =
			reply.decision === "allow-once" ? match.allowKey : match.denyKey;
		if (!(await sendKey(data.terminal, key, data.pid).catch(() => false)))
			return false;

		for (const ms of REPLY_POLL_MS) {
			await pause(ms);
			const status = stepStatus(prompt.sessionId, data.step);
			if (status === null || status === 9) continue;
			return reply.decision === "allow-once" || status === 6 || status === 7;
		}
		return false;
	});
}
