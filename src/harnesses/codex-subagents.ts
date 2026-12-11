import { isAbsolute } from "node:path";
import type { Agent } from "../types.ts";
import { codexControlReady, codexRpc } from "./codex-rpc.ts";
import { codexTaskAddress } from "./codex-spawn.ts";
import { SUBAGENT_KEY, subagentMs, subagentText } from "./omp-subagents.ts";
import { subagentRow } from "./shared.ts";
import type { FoundSubagent } from "./types.ts";

interface CodexThread {
	source?: {
		subAgent?: {
			thread_spawn?: { parent_thread_id?: string; agent_path?: string };
		};
	};
	id?: string;
	cwd?: string;
	parentThreadId?: string | null;
	agentNickname?: string | null;
	agentRole?: string | null;
	name?: string | null;
	preview?: string | null;
	createdAt?: number;
	updatedAt?: number;
	status?: { type?: string } | null;
	canAcceptDirectInput?: boolean | null;
	path?: string | null;
}

export async function listCodexSubagents(
	agent: Agent,
): Promise<FoundSubagent[]> {
	if (!agent.sessionId || !(await codexControlReady())) return [];
	const threads: CodexThread[] = [];
	const seen = new Set<string>();
	let cursor: string | null = null;
	try {
		do {
			const [page] = (await codexRpc(
				[
					[
						"thread/list",
						{
							sourceKinds: ["subAgentThreadSpawn"],
							ancestorThreadId: agent.sessionId,
							limit: 100,
							...(cursor && { cursor }),
						},
					],
				],
				{ timeoutMs: 4000, experimental: true },
			)) as [{ data?: CodexThread[]; nextCursor?: string | null }];
			if (!Array.isArray(page?.data)) break;
			threads.push(...page.data);
			cursor = page.nextCursor ?? null;
			if (!cursor || seen.has(cursor)) break;
			seen.add(cursor);
		} while (cursor);
	} catch {
		return [];
	}
	const ids = new Set(threads.map((t) => t.id));
	const out: FoundSubagent[] = [];
	// Grandchildren name a child as their parent: keep the whole subtree.
	const mine = new Set([agent.sessionId]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const t of threads)
			if (
				t.id &&
				!mine.has(t.id) &&
				t.parentThreadId &&
				mine.has(t.parentThreadId)
			) {
				mine.add(t.id);
				grew = true;
			}
	}
	for (const t of threads) {
		if (
			!t.id ||
			t.id === agent.sessionId ||
			!mine.has(t.id) ||
			!SUBAGENT_KEY.test(t.id)
		)
			continue;
		const status = t.status?.type;
		const updatedAt = subagentMs(t.updatedAt) || subagentMs(t.createdAt);
		const state =
			agent.status === "gone"
				? "done"
				: status === "active"
					? "running"
					: status === "idle"
						? "idle"
						: "done";
		const spawn = t.source?.subAgent?.thread_spawn;
		const parent = t.parentThreadId ?? null;
		const address =
			spawn?.parent_thread_id === parent
				? codexTaskAddress(spawn?.agent_path)
				: undefined;
		out.push(
			subagentRow({
				key: t.id,
				...(address && { codexTaskAddress: address }),
				name:
					subagentText(t.agentNickname, 80) ??
					subagentText(t.name, 80) ??
					subagentText(t.preview, 80) ??
					"Subagent",
				kind: "thread",
				agentType: subagentText(t.agentRole, 80),
				description: subagentText(t.preview, 300),
				state,
				waitStatus:
					agent.status === "gone"
						? "gone"
						: status === "active"
							? "busy"
							: status === "idle"
								? "idle"
								: "unknown",
				startedAt: subagentMs(t.createdAt),
				updatedAt,
				finishedAt: state === "done" ? updatedAt : null,
				parentKey:
					parent && parent !== agent.sessionId && ids.has(parent)
						? parent
						: null,
				sessionId: t.id,
				...(typeof t.cwd === "string" && isAbsolute(t.cwd) && { cwd: t.cwd }),
				...(state !== "done" &&
					t.canAcceptDirectInput === true && { direct: true }),
				file: typeof t.path === "string" && t.path ? t.path : null,
			}),
		);
	}
	// A saved and a newer thread may share the same provider address. Remove
	// aliases before the roster is filtered or sent over a bounded mesh page.
	const addresses = new Set<string>();
	const ambiguous = new Set<string>();
	for (const { codexTaskAddress: address } of out) {
		if (!address) continue;
		if (addresses.has(address)) ambiguous.add(address);
		addresses.add(address);
	}
	for (const row of out) {
		if (row.codexTaskAddress && ambiguous.has(row.codexTaskAddress))
			delete row.codexTaskAddress;
	}
	return out;
}

// --- OpenCode ----------------------------------------------------------

/**
 * OpenCode (2.2.5): a subagent is a child session (`parentID`), listed by
 * `GET /api/session?parentID=…` on the shared service. Running ones are in
 * `session.active`; the others are idle while recently updated (IDLE_MAX_MS),
 * then done. Follow verified parent IDs to place nested sessions under their root.
 */
