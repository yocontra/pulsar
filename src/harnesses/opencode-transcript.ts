import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parsePush } from "../push-frame.ts";
import { openReadOnlyDb } from "../sqlite.ts";
import { toolAction } from "../transcripts/activity.ts";
import {
	callEvent,
	contentText,
	obj,
	pushEvent,
	resultEvents,
	str,
} from "../transcripts/summary.ts";
import {
	newParseState,
	type ParseState,
	type TranscriptEvent,
	type TranscriptPage,
	type TranscriptSupport,
} from "../transcripts/types.ts";
import type { FoundSubagent, SessionRef } from "./types.ts";

export function opencodeDbPath(): string {
	const data = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
	return join(data, "opencode", "opencode.db");
}

const open = openReadOnlyDb;

export function nativeOpencodeId(id: string) {
	return /^ses_[A-Za-z0-9]{1,100}$/.test(id);
}

export async function searchOpencodeSessions(terms: string[]) {
	const db = open(opencodeDbPath());
	try {
		return db
			.prepare(`SELECT id,title AS name FROM session_v2 WHERE parent_id IS NULL AND NOT EXISTS(
			SELECT 1 FROM json_each(?) WHERE instr(lower(coalesce(title,'') || ' ' || directory),value)=0
		) ORDER BY time_updated DESC LIMIT 30`)
			.all(JSON.stringify(terms))
			.flatMap((row) =>
				typeof row.id === "string" &&
				nativeOpencodeId(row.id) &&
				typeof row.name === "string"
					? [{ id: row.id, name: row.name }]
					: [],
			);
	} finally {
		db.close();
	}
}
export async function readOpencodeSession(id: string) {
	if (!nativeOpencodeId(id)) return null;
	try {
		const db = open(opencodeDbPath());
		try {
			const row = db
				.prepare(
					"SELECT directory, time_updated FROM session_v2 WHERE id = ? AND parent_id IS NULL",
				)
				.get(id);
			return typeof row?.directory === "string" &&
				isAbsolute(row.directory) &&
				typeof row.time_updated === "number"
				? { cwd: row.directory, lastSeen: row.time_updated }
				: null;
		} finally {
			db.close();
		}
	} catch {
		return null;
	}
}

/** OpenCode stores the exact parent link and each child's workspace in SQLite. */
export async function listArchivedOpencodeChildren(
	root: string,
	key?: string,
): Promise<FoundSubagent[]> {
	if (!nativeOpencodeId(root) || (key && !nativeOpencodeId(key))) return [];
	try {
		const db = open(opencodeDbPath());
		try {
			const byId = db.prepare(
				"SELECT id,parent_id,title,directory,time_created,time_updated FROM session_v2 WHERE id=?",
			);
			if (byId.get(root)?.parent_id !== null) return [];
			type Session = NonNullable<ReturnType<typeof byId.get>>;
			const rows: Session[] = [];
			const seen = new Set([root]);
			if (key) {
				const child = byId.get(key);
				let parent = child?.parent_id;
				for (
					let depth = 0;
					child && typeof parent === "string" && depth < 32;
					depth++
				) {
					if (parent === root) {
						rows.push(child);
						break;
					}
					if (seen.has(parent) || !nativeOpencodeId(parent)) break;
					seen.add(parent);
					parent = byId.get(parent)?.parent_id;
				}
			} else {
				const children = db.prepare(
					`SELECT id,parent_id,title,directory,time_created,time_updated FROM session_v2
					WHERE parent_id=? ORDER BY time_updated DESC,id LIMIT ?`,
				);
				const parents = [root];
				for (const parent of parents) {
					if (rows.length >= 200) break;
					for (const row of children.all(parent, 200 - rows.length)) {
						const id = row.id;
						if (typeof id !== "string" || !nativeOpencodeId(id) || seen.has(id))
							continue;
						seen.add(id);
						parents.push(id);
						rows.push(row);
					}
				}
			}
			return rows.flatMap((row): FoundSubagent[] => {
				const id = row.id;
				if (typeof id !== "string" || typeof row.time_updated !== "number")
					return [];
				return [
					{
						key: id,
						sessionId: id,
						file: null,
						name: str(row.title)?.slice(0, 120) ?? "OpenCode child",
						...(typeof row.directory === "string" &&
							isAbsolute(row.directory) && { cwd: row.directory }),
						kind: "session",
						state: "done",
						agentType: null,
						description: null,
						startedAt:
							typeof row.time_created === "number"
								? row.time_created
								: row.time_updated,
						updatedAt: row.time_updated,
						finishedAt: row.time_updated,
						callId: null,
						parentKey:
							typeof row.parent_id === "string" && row.parent_id !== root
								? row.parent_id
								: null,
					},
				];
			});
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}

interface Row {
	id: string;
	seq: number;
	type: string;
	time_created: number;
	data: string;
}

function events(row: Row, state: ParseState): TranscriptEvent[] {
	let data: Record<string, unknown> | null;
	try {
		data = obj(JSON.parse(row.data));
	} catch {
		return [];
	}
	if (!data) return [];
	const base = { id: row.id, ts: row.time_created };
	if (row.type === "user" && typeof data.text === "string") {
		const push = parsePush(data.text);
		return [
			push
				? pushEvent(base, push)
				: { ...base, role: "user", kind: "text", text: data.text },
		];
	}
	if (row.type === "compaction" && data.status === "completed")
		return [
			{
				...base,
				role: "system",
				kind: "system",
				subtype: "compacted",
				text: "Conversation compacted",
			},
		];
	if (row.type !== "assistant") return [];
	const out: TranscriptEvent[] = [];
	const model = str(obj(data.model)?.id);
	const parts = Array.isArray(data.content) ? data.content : [];
	for (const [index, part] of parts.entries()) {
		const block = obj(part);
		if (!block) continue;
		const item = { ...base, id: `${row.id}#${index}`, model };
		if (block.type === "text" && typeof block.text === "string" && block.text)
			out.push({ ...item, role: "assistant", kind: "text", text: block.text });
		if (block.type === "tool" && typeof block.name === "string") {
			const callId = str(block.id) ?? item.id;
			const status = obj(block.state);
			const call = callEvent(state, item, block.name, callId, status?.input);
			if (
				status?.status === "completed" ||
				status?.status === "error" ||
				status?.status === "failed"
			) {
				const output = contentText(status.content) || str(status.error) || "";
				out.push(
					...resultEvents(
						state,
						{ ...item, id: `${item.id}:result` },
						callId,
						output,
						status.status !== "completed",
					),
				);
			} else out.push(call);
		}
	}
	const error = str(obj(data.error)?.message);
	if (error)
		out.push({
			...base,
			id: `${row.id}#error`,
			role: "system",
			kind: "system",
			subtype: "turn_error",
			text: error,
		});
	return out;
}

/** Read recent actions without decoding large tool outputs or returning message text. */
export function opencodeActivity(sessionId: string): string | null {
	if (!nativeOpencodeId(sessionId)) return null;
	try {
		const db = open(opencodeDbPath());
		try {
			const rows = db
				.prepare(`
				SELECT type, CASE WHEN type = 'assistant' AND octet_length(data) <= 65536
					THEN data END AS data
				FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 8
			`)
				.iterate(sessionId);
			for (const row of rows) {
				if (row.type === "user") return "Received a prompt";
				if (row.type !== "assistant") continue;
				if (typeof row.data !== "string") return null;
				const message = obj(JSON.parse(row.data));
				if (!Array.isArray(message?.content)) continue;
				for (let i = message.content.length - 1; i >= 0; i--) {
					const block = obj(message.content[i]);
					if (
						block?.type === "text" &&
						typeof block.text === "string" &&
						block.text.trim()
					)
						return "Sent a reply";
					if (block?.type !== "tool" || typeof block.name !== "string")
						continue;
					const status = obj(block.state)?.status;
					if (status === "error" || status === "failed")
						return "Tool returned an error";
					return toolAction(block.name, status === "completed");
				}
			}
		} finally {
			db.close();
		}
	} catch {
		// Unsupported schemas or a database that is not readable yet.
	}
	return null;
}

const PAGE = 40;
const windowQuery =
	"FROM session_message WHERE session_id = ? AND seq < ? AND type IN ('assistant','user','compaction') ORDER BY seq DESC LIMIT ?";

export const opencodeTranscript: TranscriptSupport<SessionRef> = {
	needsSession: true,
	locate({ sessionId, cwd }) {
		if (!sessionId) return null;
		const path = opencodeDbPath();
		try {
			const db = open(path);
			try {
				if (!db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(sessionId))
					return null;
			} finally {
				db.close();
			}
		} catch {
			return null;
		}
		let lastStamp: string | undefined;
		function read(cursor: string | null, changesOnly: false): TranscriptPage;
		function read(
			cursor: string | null,
			changesOnly: true,
		): TranscriptPage | null;
		function read(
			cursor: string | null,
			changesOnly: boolean,
		): TranscriptPage | null {
			const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
			if (!Number.isSafeInteger(before)) return { events: [], cursor: null };
			const db = open(path);
			try {
				let stamp: string | undefined;
				if (changesOnly) {
					db.exec("BEGIN");
					stamp = JSON.stringify(
						db
							.prepare(`SELECT seq, time_updated ${windowQuery}`)
							.all(sessionId!, before, PAGE),
					);
					if (stamp === lastStamp) return null;
				}
				const rows = db
					.prepare(`SELECT id, seq, type, time_created, data ${windowQuery}`)
					.all(sessionId!, before, PAGE + 1) as unknown as Row[];
				const page = rows.slice(0, PAGE).reverse();
				const state = newParseState({ cwd });
				const result = {
					events: page.flatMap((row) => events(row, state)),
					cursor: rows.length > PAGE ? String(page[0]!.seq) : null,
				};
				if (changesOnly) lastStamp = stamp;
				return result;
			} finally {
				db.close();
			}
		}
		return {
			kind: "poll",
			intervalMs: 2500,
			fetch: async (cursor) => read(cursor, false),
			poll: async () => read(null, true),
		};
	},
	parse: () => [],
};
