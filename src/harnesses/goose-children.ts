import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parsePush } from "../push-frame.ts";
import { openReadOnlyDb } from "../sqlite.ts";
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
	type TranscriptEvent,
	type TranscriptPage,
} from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import { gooseUsagePath } from "../usage/goose.ts";
import {
	hash,
	MAX_CHILDREN,
	managedAcpSubagentDriver,
} from "./acp-child-index.ts";
import type { FoundSubagent } from "./types.ts";

export const GOOSE_SESSION = /^\d{8}_\d{1,16}$/;
type Row = {
	id: string;
	parent_session_id: string;
	working_dir: string;
	name: string;
	description: string;
	user_set_name: number;
	first_text: string | null;
	created_at: number;
	updated_at: number;
};
const cols = `s.id,s.parent_session_id,s.working_dir,s.name,s.user_set_name,s.description,
	unixepoch(s.created_at)*1000 AS created_at,unixepoch(s.updated_at)*1000 AS updated_at,
	(SELECT CASE WHEN length(CAST(content_json AS BLOB)) <= 262144 AND json_valid(content_json)
		AND json_valid(metadata_json) AND json_extract(metadata_json,'$.userVisible')=1
		THEN substr(json_extract(content_json,'$[0].text'),1,256) END
	 FROM messages WHERE session_id=s.id AND role='user' ORDER BY id LIMIT 1) AS first_text`;
function inside(root: string, path: string) {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
async function read<T>(
	parent: Pick<Agent, "cwd" | "sessionId">,
	fn: (db: DatabaseSync, cwd: string) => T | Promise<T>,
	fallback: T,
): Promise<T> {
	if (!parent.sessionId || !GOOSE_SESSION.test(parent.sessionId) || !parent.cwd)
		return fallback;
	let db: DatabaseSync | undefined;
	try {
		db = openReadOnlyDb(gooseUsagePath());
		db.exec("BEGIN");
		const root = db
			.prepare(
				"SELECT working_dir FROM sessions WHERE id=? AND session_type='acp' AND parent_session_id IS NULL",
			)
			.get(parent.sessionId);
		if (
			typeof root?.working_dir !== "string" ||
			!isAbsolute(root.working_dir) ||
			(await realpath(root.working_dir)) !== (await realpath(parent.cwd))
		)
			return fallback;
		return await fn(db, root.working_dir);
	} catch {
		return fallback;
	} finally {
		db?.close();
	}
}
async function rows(
	db: DatabaseSync,
	parent: string,
	cwd: string,
): Promise<Row[]> {
	const candidates = db
		.prepare(`WITH RECURSIVE children(id,depth) AS (
		SELECT id,1 FROM sessions WHERE parent_session_id=? AND session_type='sub_agent'
		UNION ALL SELECT s.id,c.depth+1 FROM sessions s JOIN children c ON s.parent_session_id=c.id
		WHERE s.session_type='sub_agent' AND c.depth<16 LIMIT ?)
		SELECT ${cols} FROM sessions s JOIN children c ON s.id=c.id ORDER BY c.depth`)
		.all(parent, MAX_CHILDREN)
		.filter((r) => {
			if (
				typeof r.working_dir !== "string" ||
				!isAbsolute(r.working_dir) ||
				!GOOSE_SESSION.test(String(r.id))
			)
				return false;
			return inside(cwd, r.working_dir);
		}) as unknown as Row[];
	const root = await realpath(cwd);
	const dirs = new Map(
		await Promise.all(
			[...new Set(candidates.map((r) => r.working_dir))].map(
				async (dir) =>
					[
						dir,
						dir === cwd ? root : await realpath(dir).catch(() => null),
					] as const,
			),
		),
	);
	const owners = new Set([parent]);
	return candidates.filter((row) => {
		if (!owners.has(row.parent_session_id) || owners.has(row.id)) return false;
		const actual = dirs.get(row.working_dir);
		if (!actual || !inside(root, actual)) return false;
		row.working_dir = actual;
		owners.add(row.id);
		const prefix = `Subagent ID: ${row.id}\n\n`;
		if (
			!row.user_set_name &&
			/^Delegated task$/i.test(row.name) &&
			row.first_text?.startsWith(prefix)
		) {
			row.name =
				row.first_text
					.slice(prefix.length)
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 100) || row.name;
		}
		return true;
	});
}
export function gooseFinishedDelegates(
	root: string,
	cwd: string,
	parent: string,
	pending: ReadonlySet<string>,
) {
	return read(
		{ sessionId: root, cwd },
		async (db, verifiedCwd) => {
			const candidates = (await rows(db, root, verifiedCwd)).filter(
				(r) => r.parent_session_id === parent && pending.has(r.id),
			);
			if (!candidates.length) return [];
			const complete = new Set(
				db
					.prepare(`SELECT json_extract(metadata_json,'$.operations.foreground_subagent.delivered') AS child
		FROM (SELECT metadata_json FROM messages WHERE session_id=? ORDER BY id DESC LIMIT 256)
		WHERE json_valid(metadata_json)`)
					.all(parent)
					.map((r) => r.child),
			);
			return candidates.filter((r) => complete.has(r.id));
		},
		[],
	);
}
function task(parent: string, r: Row): FoundSubagent {
	return {
		key: hash(r.id),
		sessionId: r.id,
		parentKey:
			r.parent_session_id === parent ? null : hash(r.parent_session_id),
		name: r.name || "Goose delegate",
		kind: "task",
		agentType: "delegate",
		description: r.description || null,
		state: "unknown",
		startedAt: r.created_at,
		updatedAt: r.updated_at,
		finishedAt: null,
		callId: null,
		file: null,
		fileAvailable: true,
		cwd: r.working_dir,
		historyOnly: true,
	};
}
function page(db: DatabaseSync, child: string, before: number): TranscriptPage {
	const result = db
		.prepare(`SELECT id, role,created_timestamp,content_json FROM messages WHERE session_id=? AND id<?
	   AND json_valid(metadata_json) AND json_extract(metadata_json,'$.userVisible')=1 AND length(CAST(content_json AS BLOB))<=262144 ORDER BY id DESC LIMIT 41`)
		.all(child, before);
	const more = result.length === 41,
		shown = result.slice(0, 40).reverse(),
		events: TranscriptEvent[] = [],
		state = newParseState();
	for (const row of shown) {
		if (row.role !== "user" && row.role !== "assistant") continue;
		let parts: unknown;
		try {
			parts = JSON.parse(String(row.content_json));
		} catch {
			continue;
		}
		if (!Array.isArray(parts)) continue;
		for (const [i, part] of parts.entries()) {
			const p = obj(part);
			if (!p) continue;
			const base = {
				id: `goose:${child}:${row.id}:${i}`,
				ts: Number(row.created_timestamp) * 1000,
			};
			if (p.type === "text" && typeof p.text === "string") {
				const frame = row.role === "user" && parsePush(p.text);
				events.push(
					frame
						? pushEvent(base, frame)
						: { ...base, kind: "text", role: row.role, text: p.text },
				);
			}
			const call = obj(obj(p.toolCall)?.value);
			if (
				row.role === "assistant" &&
				p.type === "toolRequest" &&
				typeof p.id === "string" &&
				typeof call?.name === "string"
			)
				events.push(callEvent(state, base, call.name, p.id, call.arguments));
			if (
				row.role === "user" &&
				p.type === "toolResponse" &&
				typeof p.id === "string"
			) {
				const response = obj(p.toolResult),
					value = obj(response?.value);
				const blocks = Array.isArray(value?.content)
					? value.content.filter((b) => {
							const audience = obj(obj(b)?.annotations)?.audience;
							return !Array.isArray(audience) || audience.includes("user");
						})
					: [];
				events.push(
					...resultEvents(
						state,
						base,
						p.id,
						contentText(blocks),
						value?.isError === true || response?.status === "error",
						str(value?.name),
					),
				);
			}
		}
	}
	return { events, cursor: more ? String(shown[0]!.id) : null };
}
export const gooseManagedChildren: typeof managedAcpSubagentDriver = {
	...managedAcpSubagentDriver,
	subagents: {
		async list(parent) {
			const native = await read(
				parent,
				async (db, cwd) =>
					(await rows(db, parent.sessionId!, cwd)).map((r) =>
						task(parent.sessionId!, r),
					),
				[],
			);
			const found = new Map(native.map((r) => [r.key, r]));
			for (const row of await managedAcpSubagentDriver.subagents!.list(
				parent,
			)) {
				const saved = found.get(row.key);
				found.set(
					row.key,
					saved
						? {
								...row,
								name: saved.name,
								cwd: saved.cwd,
								startedAt: saved.startedAt,
								updatedAt: Math.max(saved.updatedAt, row.updatedAt),
							}
						: row,
				);
			}
			return [...found.values()];
		},
		async transcript(parent, child) {
			const actor = child.sessionId;
			if (!actor || !GOOSE_SESSION.test(actor) || hash(actor) !== child.key)
				return null;
			if (
				!(await read(
					parent,
					async (db, cwd) =>
						(
							await rows(db, parent.sessionId!, cwd)
						).some((r) => r.id === actor),
					false,
				))
			)
				return managedAcpSubagentDriver.subagents!.transcript!(parent, child);
			return {
				source: {
					kind: "poll",
					fetch: async (cursor) => {
						const before =
							cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
						if (!Number.isSafeInteger(before) || before < 1)
							return { events: [], cursor: null };
						return read(
							parent,
							async (db, cwd) =>
								(await rows(db, parent.sessionId!, cwd)).some(
									(r) => r.id === actor,
								)
									? page(db, actor, before)
									: { events: [], cursor: null },
							{ events: [], cursor: null },
						);
					},
				},
				parse: () => [],
			};
		},
	},
};
