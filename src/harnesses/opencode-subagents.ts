import { isAbsolute } from "node:path";
import { processSnapshot } from "../processes.ts";
import type { Agent } from "../types.ts";
import {
	IDLE_MAX_MS,
	SUBAGENT_KEY,
	subagentMs,
	subagentText,
} from "./omp-subagents.ts";
import { opencodeGet, opencodeServiceRunning } from "./opencode-api.ts";
import { subagentRow } from "./shared.ts";
import type { FoundSubagent } from "./types.ts";

interface OpencodeSession {
	id?: string;
	parentID?: string | null;
	location?: { directory?: string };
	directory?: string;
	title?: string | null;
	agent?: string | null;
	time?: { created?: number; updated?: number };
}

export async function listOpencodeSubagents(
	agent: Agent,
	now = Date.now(),
): Promise<FoundSubagent[]> {
	if (!agent.sessionId || !SUBAGENT_KEY.test(agent.sessionId)) return [];
	// `opencode api` starts a service when none runs: only ask one that does.
	const table = await processSnapshot();
	if (!opencodeServiceRunning(table)) return [];
	const childrenOf = (id: string) =>
		opencodeGet<OpencodeSession[]>(
			table,
			`/api/session?parentID=${encodeURIComponent(id)}`,
		);
	const [first, active] = await Promise.all([
		childrenOf(agent.sessionId),
		opencodeGet<Record<string, { type?: string }>>(
			table,
			"/api/session/active",
		),
	]);
	const running = active ?? {};
	const sessions: (OpencodeSession & { id: string; parentID: string })[] = [];
	const seen = new Set([agent.sessionId]);
	function append(parent: string, rows: OpencodeSession[] | null) {
		if (!Array.isArray(rows)) return;
		for (const row of rows) {
			if (
				!row?.id ||
				row.parentID !== parent ||
				!SUBAGENT_KEY.test(row.id) ||
				seen.has(row.id)
			)
				continue;
			seen.add(row.id);
			sessions.push({ ...row, id: row.id, parentID: parent });
		}
	}
	append(agent.sessionId, first);
	// List recent descendants in one request instead of probing every leaf.
	// Include each direct child even when it predates the bounded recent page.
	if (sessions.length) {
		const recent = await opencodeGet<OpencodeSession[]>(
			table,
			"/api/session?limit=500&order=desc",
		);
		const byParent = new Map<string, OpencodeSession[]>();
		for (const row of Array.isArray(recent) ? recent : []) {
			if (!row?.parentID) continue;
			const children = byParent.get(row.parentID);
			if (children) children.push(row);
			else byParent.set(row.parentID, [row]);
		}
		for (const session of sessions)
			append(session.id, byParent.get(session.id) ?? null);
	}
	const out: FoundSubagent[] = [];
	for (const s of sessions) {
		const updatedAt =
			subagentMs(s.time?.updated) || subagentMs(s.time?.created);
		const cwd = s.location?.directory ?? s.directory;
		const state =
			agent.status === "gone"
				? "done"
				: running[s.id]?.type === "running"
					? "running"
					: now - updatedAt < IDLE_MAX_MS
						? "idle"
						: "done";
		out.push(
			subagentRow({
				key: s.id,
				...(typeof cwd === "string" && isAbsolute(cwd) && { cwd }),
				name: subagentText(s.title, 80) ?? "Subagent",
				kind: "session",
				agentType: subagentText(s.agent, 80),
				state,
				waitStatus:
					agent.status === "gone"
						? "gone"
						: !active || typeof active !== "object" || Array.isArray(active)
							? "unknown"
							: !Object.hasOwn(active, s.id)
								? "idle"
								: active[s.id]?.type === "running"
									? "busy"
									: "unknown",
				startedAt: subagentMs(s.time?.created),
				updatedAt,
				finishedAt: state === "done" ? updatedAt : null,
				parentKey: s.parentID === agent.sessionId ? null : s.parentID,
				sessionId: s.id,
			}),
		);
	}
	return out;
}
