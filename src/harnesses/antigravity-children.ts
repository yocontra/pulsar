import { lstat, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_CHILDREN } from "./acp-child-index.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "./antigravity-ident.ts";
import { fields, message, utf8 } from "./antigravity-proto.ts";
import { subagentRow, withReadOnlyDb } from "./shared.ts";
import type {
	FoundSubagent,
	HarnessDriver,
	SubagentTranscript,
} from "./types.ts";

const MAX_DEPTH = 12;

function string(value: unknown, max: number): string | null {
	return typeof value === "string" ? value.trim().slice(0, max) || null : null;
}

function state(row: Record<string, unknown>): FoundSubagent["state"] {
	if (row.killed === 1) return "done";
	switch (row.status) {
		case "CASCADE_RUN_STATUS_BUSY":
		case "CASCADE_RUN_STATUS_RUNNING":
		case "CASCADE_RUN_STATUS_CANCELING":
			return "running";
		case "CASCADE_RUN_STATUS_IDLE":
			return row.not_fully_idle === 1 ? "running" : "idle";
		default:
			return "unknown";
	}
}

function childDisplayName(raw: unknown, agentType: string | null) {
	if (!(raw instanceof Uint8Array) || !agentType) return null;
	try {
		const profile = message(message(fields(raw).get(17)).get(8));
		if (utf8(profile.get(1)) !== agentType) return null;
		const name = utf8(profile.get(2)).trim();
		return name.length <= 120 && !/\p{C}/u.test(name) ? name || null : null;
	} catch {
		return null;
	}
}

function rows(
	directory: string,
	root: string,
	includeNames = false,
): Record<string, unknown>[] {
	try {
		return withReadOnlyDb(
			join(dirname(directory), "conversation_summaries.db"),
			(db) => {
				const columns = new Set(
					db
						.prepare("PRAGMA table_info(conversation_summaries)")
						.all()
						.map((row) => row.name),
				);
				if (!columns.has("parent_conversation_id")) return [];
				const summary =
					includeNames && columns.has("raw_summary")
						? "CASE WHEN length(s.raw_summary) <= 16384 THEN s.raw_summary END"
						: "NULL";
				const agentName = columns.has("agent_name")
					? "s.agent_name"
					: "NULL AS agent_name";
				const active = columns.has("not_fully_idle")
					? "s.not_fully_idle"
					: "0 AS not_fully_idle";
				const killed = columns.has("killed") ? "s.killed" : "0 AS killed";
				return db
					.prepare(`
			WITH RECURSIVE children(id, depth, modified) AS (
				SELECT conversation_id, 1, last_modified_time
				FROM conversation_summaries
				WHERE parent_conversation_id = ?1 AND conversation_id <> ?1
				UNION ALL
				SELECT summaries.conversation_id, children.depth + 1, summaries.last_modified_time
				FROM conversation_summaries AS summaries
				JOIN children ON summaries.parent_conversation_id = children.id
				WHERE children.depth < ${MAX_DEPTH} AND summaries.conversation_id <> ?1
				ORDER BY 3 DESC
				LIMIT ${MAX_CHILDREN}
			)
			SELECT
				s.conversation_id, s.parent_conversation_id, s.title, ${summary} AS raw_summary,
				${agentName}, s.last_modified_time, s.status,
				${active}, ${killed}
			FROM children
			JOIN conversation_summaries AS s ON s.conversation_id = children.id
			ORDER BY children.depth
		`)
					.all(root);
			},
		);
	} catch {
		return [];
	}
}

function* descendants(directory: string, root: string, includeNames = false) {
	const eligible = new Set([root]);
	for (const row of rows(directory, root, includeNames)) {
		const key = row.conversation_id;
		const parent = row.parent_conversation_id;
		if (
			typeof key !== "string" ||
			!ANTIGRAVITY_SESSION_ID.test(key) ||
			typeof parent !== "string" ||
			!eligible.has(parent) ||
			eligible.has(key)
		)
			continue;
		eligible.add(key);
		yield { row, key, parent };
	}
}

export function antigravityChildParents(directory: string, root: string) {
	return new Map(
		Array.from(descendants(directory, root), ({ key, parent }) => [
			key,
			parent,
		]),
	);
}

export function antigravityRootOf(directory: string, child: string) {
	if (!ANTIGRAVITY_SESSION_ID.test(child)) return null;
	try {
		return withReadOnlyDb(
			join(dirname(directory), "conversation_summaries.db"),
			(db) => {
				const find = db.prepare(
					"SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?",
				);
				let id = child;
				const seen = new Set<string>([child]);
				for (let depth = 0; depth < MAX_DEPTH; depth++) {
					const row = find.get(id);
					const parent = row?.parent_conversation_id;
					if (
						!row ||
						typeof parent !== "string" ||
						!ANTIGRAVITY_SESSION_ID.test(parent) ||
						seen.has(parent)
					)
						break;
					seen.add(parent);
					id = parent;
				}
				return id !== child ? id : null;
			},
		);
	} catch {
		return null;
	}
}

export function antigravityChildOf(
	directory: string,
	root: string,
	child: string,
) {
	if (
		root === child ||
		!ANTIGRAVITY_SESSION_ID.test(root) ||
		!ANTIGRAVITY_SESSION_ID.test(child)
	)
		return false;
	// Walk up from the child. The child list has a limit, this check has none.
	try {
		return withReadOnlyDb(
			join(dirname(directory), "conversation_summaries.db"),
			(db) => {
				const find = db.prepare(
					"SELECT * FROM conversation_summaries WHERE conversation_id = ?",
				);
				let id = child;
				for (let depth = 0; depth < MAX_DEPTH; depth++) {
					const row = find.get(id);
					const parent = row?.parent_conversation_id;
					if (
						!row ||
						typeof parent !== "string" ||
						!ANTIGRAVITY_SESSION_ID.test(parent) ||
						state(row) === "done"
					)
						return false;
					if (parent === root) return true;
					id = parent;
				}
				return false;
			},
		);
	} catch {
		return false;
	}
}

export async function waitForAntigravityChild(
	root: string,
	child: string,
	signal: AbortSignal,
	directory = antigravityConversations(),
) {
	for (const ms of [0, 50, 150, 350, 700, 1000]) {
		if (ms) await delay(ms, undefined, { signal });
		if (signal.aborted) return false;
		if (antigravityChildOf(directory, root, child)) return true;
	}
	return false;
}

export function antigravityChildSupport(
	conversations: () => string,
	transcript: (
		sessionId: string,
		path: string,
	) => Promise<SubagentTranscript | null>,
): NonNullable<HarnessDriver["subagents"]> {
	return {
		invocationHook: true,
		async stamp(agent) {
			if (!agent.sessionId || !ANTIGRAVITY_SESSION_ID.test(agent.sessionId))
				return null;
			const summary = join(
				dirname(conversations()),
				"conversation_summaries.db",
			);
			const times = await Promise.all(
				[summary, `${summary}-wal`].map((file) =>
					stat(file).then(
						({ mtimeMs }) => mtimeMs,
						() => null,
					),
				),
			);
			return times[0] == null ? null : times.join(":");
		},
		async list(agent) {
			const root = agent.sessionId;
			if (!root || !ANTIGRAVITY_SESSION_ID.test(root)) return [];
			const directory = conversations();
			const result: FoundSubagent[] = [];
			for (const { row, key, parent } of descendants(directory, root, true)) {
				const path = join(directory, `${key}.db`);
				const file = await lstat(path).catch(() => null);
				const modified =
					typeof row.last_modified_time === "string"
						? Date.parse(row.last_modified_time)
						: NaN;
				const updatedAt = Number.isFinite(modified)
					? modified
					: (file?.mtimeMs ?? 0);
				const born = file?.birthtimeMs;
				const status = state(row);
				const name = string(row.agent_name, 120);
				result.push(
					subagentRow({
						key,
						sessionId: key,
						file: file?.isFile() ? path : null,
						fileAvailable: file?.isFile() === true,
						name:
							string(row.title, 120) ??
							childDisplayName(row.raw_summary, name) ??
							name ??
							"Antigravity child",
						kind: "session",
						agentType: name,
						state: status,
						startedAt: born && born <= updatedAt ? born : updatedAt,
						updatedAt,
						finishedAt: status === "done" ? updatedAt : null,
						parentKey: parent === root ? null : parent,
					}),
				);
			}
			return result;
		},
		async transcript(_agent, child) {
			return child.sessionId && child.file
				? await transcript(child.sessionId, child.file)
				: null;
		},
	};
}
