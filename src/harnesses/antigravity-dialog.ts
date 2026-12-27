import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withReadOnlyDb } from "../sqlite.ts";
import { obj, parseArgs } from "../transcripts/summary.ts";
import { BoundedMap } from "../util.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "./antigravity-ident.ts";
import { fields, message, repeated, utf8 } from "./antigravity-proto.ts";
import type { TerminalCommandWait } from "./types.ts";

export interface AntigravityPendingAction {
	action: string;
	target: string;
}

export interface AntigravityPendingPermission {
	step: number;
	callId: string | null;
	toolName: string;
	args: Record<string, unknown>;
	actions: AntigravityPendingAction[];
}

const VALID_MCP_ID = /^[\w.-]{1,128}$/;

function label(value: number | Uint8Array | undefined) {
	return utf8(value)
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.trim()
		.slice(0, 180);
}

function readVerifiedAntigravityDb<T>(
	session: string,
	directory: string,
	fallback: T,
	fn: (db: DatabaseSync) => T,
): T {
	return withReadOnlyDb(join(directory, `${session}.db`), (db) => {
		if (
			db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 1").get()
				?.cascade_id !== session
		)
			return fallback;
		return fn(db);
	});
}

function withVerifiedAntigravityDb<T>(
	session: string,
	directory: string,
	fallback: T,
	fn: (db: DatabaseSync) => T,
): T {
	if (!ANTIGRAVITY_SESSION_ID.test(session)) return fallback;
	try {
		return readVerifiedAntigravityDb(session, directory, fallback, fn);
	} catch {
		return fallback;
	}
}

function dialog(payload: Uint8Array, idx: number) {
	const step = message(payload);
	if (step.get(1) !== 132 || step.get(4) !== 9) return null;
	const pending = message(step.get(56));
	const command = message(pending.get(21));
	const arguments_ = repeated(pending.get(21), 1);
	const commands = arguments_.map((raw) => {
		const argument = message(raw);
		return utf8(argument.get(1)) === "command" ? utf8(argument.get(2)) : "";
	});
	if (commands.length && commands.every(Boolean))
		return { step: idx, commands };
	for (const raw of arguments_) {
		const argument = message(raw);
		const action = label(argument.get(1));
		const target = label(argument.get(2));
		if (!target) continue;
		if (action === "command") return `Run this command? ${target}`;
		if (action === "read_file") return `Read file? ${target}`;
		if (/^[\w.-]{1,64}$/.test(action)) return `Review ${action}: ${target}`;
	}
	if (command.size) return "Review the requested permission";
	const questions = [];
	for (const raw of repeated(pending.get(22), 1, 5)) {
		const text = label(message(raw).get(1));
		if (!text) continue;
		const options = repeated(raw, 2, 8)
			.map((option) => label(message(option).get(2)))
			.filter(Boolean);
		questions.push(options.length ? `${text} (${options.join(" / ")})` : text);
	}
	return questions.join(" · ").slice(0, 180) || null;
}

function terminalWaitFromDb(
	db: DatabaseSync,
): string | TerminalCommandWait | null {
	const rows = db
		.prepare(`SELECT idx, step_type, status,
			CASE WHEN step_type=132 AND status=9 AND step_format=0 AND length(step_payload)<=65536
			     THEN step_payload END AS payload
			FROM steps ORDER BY idx DESC LIMIT 32`)
		.iterate();
	for (const row of rows) {
		if (row.step_type === 14 || row.step_type === 15) break;
		if (!(row.payload instanceof Uint8Array)) continue;
		const prompt = dialog(row.payload, Number(row.idx));
		if (prompt) return prompt;
	}
	return null;
}

export function antigravityTerminalWaitFromDb(
	db: DatabaseSync,
	session?: string,
): string | TerminalCommandWait | null {
	if (session) {
		if (!ANTIGRAVITY_SESSION_ID.test(session)) return null;
		try {
			if (
				db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 1").get()
					?.cascade_id !== session
			)
				return null;
		} catch {
			return null;
		}
	}
	try {
		return terminalWaitFromDb(db);
	} catch {
		return null;
	}
}

export function antigravityTerminalWait(
	session: string,
	directory = antigravityConversations(),
): string | TerminalCommandWait | null {
	return withVerifiedAntigravityDb(
		session,
		directory,
		null,
		terminalWaitFromDb,
	);
}

function fallbackToolFromActions(actions: AntigravityPendingAction[]): {
	toolName: string;
	args: Record<string, unknown>;
} {
	const first = actions[0]!;
	switch (first.action) {
		case "command":
			return { toolName: "run_command", args: { CommandLine: first.target } };
		case "read_file":
		case "write_file":
		case "edit_file":
			return { toolName: first.action, args: { Path: first.target } };
		default:
			return { toolName: first.action, args: { target: first.target } };
	}
}

function pendingPermission(
	db: DatabaseSync,
): AntigravityPendingPermission | null {
	const rows = db
		.prepare(`SELECT idx, step_type, status,
		CASE WHEN length(metadata)<=65536 THEN metadata END AS metadata,
		CASE WHEN step_type=132 AND status=9 AND step_format=0 AND length(step_payload)<=65536
		     THEN step_payload END AS payload
		FROM steps ORDER BY idx DESC LIMIT 32`)
		.iterate();
	for (const row of rows) {
		if (row.step_type === 14 || row.step_type === 15) break;
		if (!(row.payload instanceof Uint8Array)) continue;
		const step = message(row.payload);
		if (step.get(1) !== 132 || step.get(4) !== 9) continue;
		const pending = message(step.get(56));
		const actions: AntigravityPendingAction[] = [];
		for (const raw of repeated(pending.get(21), 1)) {
			const arg = message(raw);
			const action = utf8(arg.get(1)).trim();
			const target = utf8(arg.get(2));
			if (action && target) actions.push({ action, target });
		}
		if (!actions.length) continue;
		const stepDesc = message(message(step.get(5)).get(4));
		const metaDesc =
			row.metadata instanceof Uint8Array
				? message(fields(row.metadata).get(4))
				: null;
		const desc = stepDesc.size ? stepDesc : metaDesc;
		const callId = desc ? utf8(desc.get(1)).trim() || null : null;
		const rawName = desc ? utf8(desc.get(2)).trim() : "";
		const rawArgs = desc
			? (obj(parseArgs(utf8(desc.get(3)))) ?? {})
			: undefined;
		let toolName = rawName;
		let args = rawArgs ?? {};
		if (
			toolName === "call_mcp_tool" &&
			typeof args.ServerName === "string" &&
			typeof args.ToolName === "string" &&
			VALID_MCP_ID.test(args.ServerName) &&
			VALID_MCP_ID.test(args.ToolName)
		) {
			toolName = `mcp__${args.ServerName}__${args.ToolName}`;
			const inner =
				typeof args.Arguments === "string"
					? obj(parseArgs(args.Arguments))
					: obj(args.Arguments);
			if (inner) args = inner;
		}
		if (!toolName) {
			const derived = fallbackToolFromActions(actions);
			toolName = derived.toolName;
			args = derived.args;
		}
		return {
			step: Number(row.idx),
			callId,
			toolName,
			args,
			actions,
		};
	}
	return null;
}

export function antigravityPendingPermission(
	session: string,
	directory = antigravityConversations(),
): AntigravityPendingPermission | null {
	return withVerifiedAntigravityDb(session, directory, null, pendingPermission);
}

// Read again after this time even if the files look unchanged.
const PENDING_MAX_AGE_MS = 5 * 60_000;
const lastPending = new BoundedMap<
	string,
	{ stamp: string; at: number; pending: AntigravityPendingPermission | null }
>(500);

export async function dbFileStamp(file: string): Promise<string | null> {
	const [db, wal] = await Promise.all(
		[file, `${file}-wal`].map((f) =>
			stat(f, { bigint: true }).catch(() => null),
		),
	);
	if (!db) return null;
	return [db, wal]
		.map((s) =>
			s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "-",
		)
		.join("|");
}

const dbStamp = dbFileStamp;

/** For polling: opens the database only after it, or its WAL, has changed. */
export async function polledAntigravityPermission(
	session: string,
	directory = antigravityConversations(),
	read: typeof readVerifiedAntigravityDb<AntigravityPendingPermission | null> = readVerifiedAntigravityDb,
): Promise<AntigravityPendingPermission | null> {
	if (!ANTIGRAVITY_SESSION_ID.test(session)) return null;
	const file = join(directory, `${session}.db`);
	// Taken before the read, so a write during the read changes the next stamp.
	const stamp = await dbStamp(file);
	if (!stamp) return null;
	const last = lastPending.get(file);
	if (last?.stamp === stamp && Date.now() - last.at < PENDING_MAX_AGE_MS)
		return last.pending;
	try {
		const pending = read(session, directory, null, pendingPermission);
		lastPending.set(file, { stamp, at: Date.now(), pending });
		return pending;
	} catch {
		// Not kept: a waiting prompt writes nothing more to trigger a new read.
		return null;
	}
}

export function antigravityStepStatus(
	session: string,
	idx: number,
	directory = antigravityConversations(),
): number | null {
	if (!Number.isSafeInteger(idx) || idx < 0) return null;
	return withVerifiedAntigravityDb(session, directory, null, (db) => {
		const row = db
			.prepare("SELECT status FROM steps WHERE idx = ? AND step_type = 132")
			.get(idx);
		return typeof row?.status === "number" ? row.status : null;
	});
}
