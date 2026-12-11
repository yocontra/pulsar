import { posix, win32 } from "node:path";
import { conversationTitle } from "../harnesses/acp-session-info.ts";
import { codexTaskAddress } from "../harnesses/codex-spawn.ts";
import { OMP_CHILD_KEY, ompRootId } from "../harnesses/omp-child-id.ts";
import {
	parentMessageRecipient,
	parentMessageSupportsAttachments,
} from "../harnesses/parent-message.ts";
import { piResumeSession } from "../harnesses/pi-child-resume.ts";
import { vibeAgentPath } from "../harnesses/vibe-child-address.ts";
import type {
	SubagentCounts,
	SubagentKind,
	SubagentList,
	SubagentRow,
	SubagentState,
} from "../http/wire.ts";
import { NOTICE_COLORS } from "../transcripts/types.ts";
import { clean } from "./protocol.ts";

const STATES = new Set<SubagentState>(["running", "idle", "done", "unknown"]);
const KINDS = new Set<SubagentKind>(["task", "teammate", "thread", "session"]);
const MAX_ITEMS = 200;

const text = (v: unknown, max: number): string | null =>
	typeof v === "string" ? clean(v, max) || null : null;

/** Keep valid paths verbatim; cleaning a path could name a different folder. */
function directory(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.length > 4096 || raw !== clean(raw, 4096))
		return null;
	return posix.isAbsolute(raw) || win32.isAbsolute(raw) ? raw : null;
}

function num(v: unknown): number {
	const n = Number(v);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function cleanCounts(v: unknown): SubagentCounts | null {
	if (!v || typeof v !== "object") return null;
	const c = v as Record<string, unknown>;
	const total = Math.min(num(c.total), 100_000) | 0;
	const running = Math.min(num(c.running), total) | 0;
	if (total <= 0) return null;
	const waiting = Math.min(num(c.waiting), total) | 0;
	return {
		total,
		running,
		...(waiting ? { waiting } : {}),
		...(c.done === undefined
			? {}
			: { done: Math.min(num(c.done), total - running) | 0 }),
	};
}

/** A peer's answer to `subagents.list` for `localParent`, as this node shows it. */
export function cleanSubagentList(
	raw: unknown,
	machineId: string,
	localParent: string,
): SubagentList {
	const list = (raw && typeof raw === "object" ? raw : {}) as Record<
		string,
		unknown
	>;
	const requested = `${localParent}/sub:`;
	const items: SubagentRow[] = [];
	for (const r of Array.isArray(list.items)
		? list.items.slice(0, MAX_ITEMS)
		: []) {
		if (!r || typeof r !== "object") continue;
		const x = r as Record<string, unknown>;
		const archived = x.archived === true;
		const id = text(x.id, 400);
		const prefix = id?.startsWith(requested)
			? requested
			: x.harness === "omp" &&
					/^omp:pid:\d+$/.test(localParent) &&
					x.parentId === localParent &&
					id &&
					ompRootId(id.split("/sub:")[0]) &&
					OMP_CHILD_KEY.test(id.split("/sub:")[1] ?? "")
				? `${id.split("/sub:")[0]}/sub:`
				: null;
		if (!id || !prefix || id.slice(prefix.length).includes("/")) continue;
		const address =
			x.harness === "codex" ? codexTaskAddress(x.codexTaskAddress) : undefined;
		const parentSub = text(x.parentSubId, 400);
		const model = text(x.model, 200);
		const state =
			!archived && STATES.has(x.state as SubagentState)
				? (x.state as SubagentState)
				: "done";
		const mode =
			!archived && (x.messaging as Record<string, unknown> | undefined)?.mode;
		const vibePath = localParent.startsWith("mistral-vibe:")
			? vibeAgentPath(x.parentMessagePath)
			: undefined;
		const recipient =
			!archived &&
			(!localParent.startsWith("mistral-vibe:") ||
				(x.harness === "mistral-vibe" && !x.parentSubId && vibePath)) &&
			(!localParent.startsWith("kimi:") ||
				(x.harness === "kimi" && x.state === "done" && !x.parentSubId)) &&
			parentMessageRecipient(
				localParent,
				id.slice(prefix.length),
				x.parentMessageRecipient,
			);
		const piSession =
			!archived &&
			x.harness === "pi" &&
			x.state === "done" &&
			!x.parentSubId &&
			piResumeSession(
				localParent,
				id.slice(prefix.length),
				x.piResumeSessionId,
			);

		items.push({
			id: `${machineId}/${id}`,
			parentId: `${machineId}/${x.harness === "omp" && typeof x.parentId === "string" && /^omp:pid:\d+$/.test(x.parentId) ? x.parentId : localParent}`,
			...(x.cwd === undefined ? {} : { cwd: directory(x.cwd) }),
			name: text(x.name, 80) ?? "Subagent",
			harness: text(x.harness, 40) ?? "unknown",
			kind: KINDS.has(x.kind as SubagentKind)
				? (x.kind as SubagentKind)
				: "task",
			color: NOTICE_COLORS.find((c) => c === x.color) ?? null,
			agentType: text(x.agentType, 80),
			...(model ? { model } : {}),
			description: text(x.description, 300),
			...(typeof x.conversationTitle === "string"
				? { conversationTitle: conversationTitle(x.conversationTitle) }
				: {}),
			state,
			...(archived && { archived: true as const }),
			startedAt: num(x.startedAt),
			updatedAt: num(x.updatedAt),
			finishedAt: x.finishedAt == null ? null : num(x.finishedAt),
			...(address && { codexTaskAddress: address }),
			callId: text(x.callId, 100),
			parentSubId: parentSub?.startsWith(prefix)
				? `${machineId}/${parentSub}`
				: null,
			hasTranscript: x.hasTranscript === true,
			canStop: !archived && x.canStop === true,
			...(!archived && x.canReadChanges === true
				? { canReadChanges: true as const }
				: {}),
			...(!archived && x.canCommands === true && { canCommands: true }),
			...(!archived &&
				x.canCommands === true &&
				typeof x.controlsRevision === "string" &&
				/^[a-f0-9]{16}$/.test(x.controlsRevision) && {
					controlsRevision: x.controlsRevision,
				}),
			...(!archived &&
				typeof x.canSteer === "boolean" && { canSteer: x.canSteer }),
			...(x.needsYou === true && state !== "done" ? { needsYou: true } : {}),
			...(recipient && {
				parentMessageRecipient: recipient,
				...(vibePath && { parentMessagePath: vibePath }),
				...(parentMessageSupportsAttachments(localParent, state === "done") &&
					x.canForwardAttachments === true && {
						canForwardAttachments: true as const,
					}),
			}),
			...(piSession && {
				piResumeSessionId: piSession,
				...(x.canForwardAttachments === true && {
					canForwardAttachments: true as const,
				}),
			}),
			messaging: {
				mode: mode === "direct" ? "direct" : "parent",
				note:
					text(
						(x.messaging as Record<string, unknown> | undefined)?.note,
						300,
					) ?? "This goes to the parent agent, naming the subagent.",
			},
		});
	}
	return {
		agentId: `${machineId}/${localParent}`,
		items,
		total: items.length,
		running: items.filter((i) => i.state === "running").length,
	};
}
