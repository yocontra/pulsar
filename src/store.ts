import { randomUUID } from "node:crypto";
import { chmod } from "node:fs/promises";
import type {
	DatabaseSync as DatabaseSyncType,
	SQLInputValue,
	StatementSync,
} from "node:sqlite";
import { attachedUploadId, splitAttached } from "./attached-text.ts";
import {
	ACP_STEER_OWNED,
	PI_STEER_OWNED,
} from "./harnesses/acp-steer-receipt.ts";
import type { ProviderDelivery } from "./harnesses/types.ts";
import type {
	AgentControlPolicy,
	AgentLineage,
	AgentProfile,
	CommandRule,
	HitlAnswer,
	HitlPayload,
	HitlRequestInfo,
	HitlStatus,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskStatus,
	ProjectPrefs,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowRunInfo,
} from "./http/wire.ts";
import { daemonLog } from "./log.ts";
import type { OutgoingPreview } from "./service/outgoing-previews.ts";
import { safeJsonParse } from "./service/util.ts";
import { loadSqlite } from "./sqlite.ts";
import {
	type Agent,
	FINAL_STATES,
	type Message,
	type Receipt,
	type ReceiptState,
} from "./types.ts";
import { retainedImageRefs, type UploadedImage } from "./upload-images.ts";

const { DatabaseSync } = loadSqlite();

const PRAGMAS = `PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA busy_timeout = 2000;
PRAGMA foreign_keys = ON;`;

const SCHEMA_V1 = `CREATE TABLE IF NOT EXISTS messages (
	id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, from_id TEXT NOT NULL, from_name TEXT NOT NULL,
	to_spec TEXT NOT NULL, body TEXT NOT NULL, priority TEXT NOT NULL, reply_to TEXT,
	expect_reply INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
CREATE TABLE IF NOT EXISTS receipts (
	message_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, state TEXT NOT NULL,
	via TEXT, detail TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (message_id, agent_id)
);
CREATE INDEX IF NOT EXISTS receipts_agent ON receipts(agent_id, state);
CREATE TABLE IF NOT EXISTS identities (
	agent_id TEXT PRIMARY KEY, name TEXT, tags TEXT NOT NULL DEFAULT '[]',
	summary TEXT, inbound TEXT, updated_at INTEGER NOT NULL
);`;

export interface EnsureStep {
	ensure: (db: DatabaseSyncType) => void;
}
export type MigrationStep = string | EnsureStep;

type ColSpec = string | readonly [string, string];
type Row = Record<string, string | number | null>;
type SqlParam = SQLInputValue;

const hasColumn = (db: DatabaseSyncType, table: string, column: string) =>
	(db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some(
		(c) => c.name === column,
	);
const ensure = (fn: (db: DatabaseSyncType) => void): EnsureStep => ({
	ensure: fn,
});
const ensureSql = (sql: string): EnsureStep => ensure((db) => db.exec(sql));
const ensureCol = (
	db: DatabaseSyncType,
	table: string,
	column: string,
	type = "TEXT DEFAULT NULL",
) => {
	if (!hasColumn(db, table, column))
		db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
};
const addCols = (
	db: DatabaseSyncType,
	table: string,
	cols: readonly ColSpec[],
) => {
	for (const c of cols)
		if (typeof c === "string") ensureCol(db, table, c);
		else ensureCol(db, table, c[0], c[1]);
};
const ensureCols = (
	table: string,
	cols: readonly ColSpec[],
	afterSql?: string,
): EnsureStep =>
	ensure((db) => {
		addCols(db, table, cols);
		if (afterSql) db.exec(afterSql);
	});

/**
 * Migrations by `PRAGMA user_version`: entry i takes the schema from version
 * i + 1 to i + 2. Additive only (new tables, new columns with defaults).
 */
export const MIGRATIONS: MigrationStep[] = [
	// 2: machine id, message origin, and the tables the pool uses.
	`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
ALTER TABLE messages ADD COLUMN origin_machine TEXT DEFAULT NULL;
ALTER TABLE messages ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0;
UPDATE messages SET received_at = created_at;
CREATE TABLE IF NOT EXISTS outbox (
	peer_machine TEXT NOT NULL, message_id TEXT NOT NULL, target_ids TEXT NOT NULL DEFAULT '[]',
	attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
	last_error TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
	PRIMARY KEY (peer_machine, message_id)
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(next_attempt_at);
CREATE TABLE IF NOT EXISTS peers (
	machine_id TEXT PRIMARY KEY, name TEXT NOT NULL, node TEXT, dns_name TEXT,
	allowed INTEGER NOT NULL DEFAULT 0, pulsar_version TEXT, fed_protocol TEXT,
	last_seen INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS passkeys (
	credential_id TEXT PRIMARY KEY, public_key BLOB NOT NULL, login TEXT NOT NULL, rp_id TEXT NOT NULL,
	sign_count INTEGER NOT NULL DEFAULT 0, transports TEXT NOT NULL DEFAULT '[]',
	label TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS approvals (
	id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, tool TEXT NOT NULL, input TEXT NOT NULL,
	input_hash TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', decision TEXT, note TEXT,
	decided_by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS approvals_state ON approvals(state, expires_at);
CREATE TABLE IF NOT EXISTS audit (
	id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, principal TEXT NOT NULL,
	op TEXT NOT NULL, target TEXT, detail TEXT, ok INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);`,
	// 3: federation state surviving restart + pool members.
	ensure((db) => {
		ensureCol(db, "outbox", "sender");
		ensureCol(db, "peers", "port", "INTEGER DEFAULT NULL");
		db.exec(`CREATE TABLE IF NOT EXISTS fed_tracking (
	message_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, targets TEXT NOT NULL DEFAULT '[]',
	sig TEXT NOT NULL DEFAULT '', until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fed_tracking_until ON fed_tracking(until);
CREATE TABLE IF NOT EXISTS pool_members (
	node_id TEXT PRIMARY KEY, name TEXT NOT NULL, login TEXT, verdict TEXT NOT NULL, at INTEGER NOT NULL
);`);
	}),
	// 4: approval context + Web Push subscriptions.
	ensure((db) => {
		addCols(db, "approvals", [
			"harness",
			"session_id",
			"prompt_id",
			"cwd",
			"branch",
			"session_grant",
			"answered_by",
			"decided_device",
			"decided_method",
		]);
		db.exec(`CREATE INDEX IF NOT EXISTS approvals_agent ON approvals(agent_id, state);
CREATE TABLE IF NOT EXISTS push_subscriptions (
	endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, login TEXT NOT NULL,
	created_at INTEGER NOT NULL, last_ok_at INTEGER, failures INTEGER NOT NULL DEFAULT 0
);`);
		ensureCol(
			db,
			"push_subscriptions",
			"passkey_session",
			"INTEGER NOT NULL DEFAULT 0",
		);
	}),
	// 5: hot reads for full inboxes and replies.
	ensureSql(
		`CREATE INDEX IF NOT EXISTS receipts_queued ON receipts(agent_id) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to);`,
	),
	// 6: durable delivery bookkeeping.
	ensure((db) => {
		ensureCol(db, "messages", "tracked", "INTEGER NOT NULL DEFAULT 0");
		addCols(db, "receipts", [
			["attempt", "INTEGER NOT NULL DEFAULT 1"],
			["due_at", "INTEGER DEFAULT NULL"],
			["delivered_gen", "TEXT DEFAULT NULL"],
			["acked_at", "INTEGER DEFAULT NULL"],
			["result", "TEXT DEFAULT NULL"],
			["resume_key", "TEXT DEFAULT NULL"],
		]);
		db.exec(
			`CREATE INDEX IF NOT EXISTS receipts_due ON receipts(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS receipts_resume ON receipts(resume_key) WHERE resume_key IS NOT NULL;`,
		);
	}),
	// 7: interactions on relayed prompts.
	ensureCols("approvals", ["kind", "prompt", "answer", "source"]),
	// 8: token usage tables.
	ensureSql(`CREATE TABLE IF NOT EXISTS usage_hourly (
	hour INTEGER NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL, session TEXT NOT NULL,
	input INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0,
	cache_write_1h INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, records INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (hour, harness, model, project, session)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_hourly_session ON usage_hourly(harness, session);
CREATE TABLE IF NOT EXISTS usage_files (
	path TEXT PRIMARY KEY, harness TEXT NOT NULL, session TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0,
	size INTEGER NOT NULL DEFAULT 0, mtime INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT '{}',
	model TEXT, context_used INTEGER, context_window INTEGER, last_at INTEGER
);
CREATE INDEX IF NOT EXISTS usage_files_session ON usage_files(harness, session);
CREATE TABLE IF NOT EXISTS usage_seen (key INTEGER PRIMARY KEY, at INTEGER NOT NULL);`),
	// 9: push notification preferences and recent agent interest.
	ensure((db) => {
		addCols(db, "push_subscriptions", [
			"turns",
			["in_app", "INTEGER NOT NULL DEFAULT 1"],
			["previews", "INTEGER NOT NULL DEFAULT 1"],
		]);
		db.exec(
			"CREATE TABLE IF NOT EXISTS agent_interest (agent_id TEXT PRIMARY KEY, at INTEGER NOT NULL);",
		);
	}),
	// 10: message search tables.
	ensureSql(`CREATE TABLE IF NOT EXISTS search_docs (
	id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, event_id TEXT NOT NULL, ts INTEGER NOT NULL,
	role TEXT NOT NULL, sender TEXT, text TEXT NOT NULL, cursor TEXT, UNIQUE (agent_id, event_id)
);
CREATE INDEX IF NOT EXISTS search_docs_ts ON search_docs(ts);
CREATE TABLE IF NOT EXISTS search_state (
	agent_id TEXT PRIMARY KEY, path TEXT, top INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);`),
	// 11: device that proved an app decision.
	ensureCols("approvals", ["decided_on"]),
	// 12: session history.
	ensureSql(
		"CREATE TABLE IF NOT EXISTS session_history (id TEXT PRIMARY KEY, binding TEXT NOT NULL)",
	),
	// 13: native response usage.
	ensureSql(`CREATE TABLE IF NOT EXISTS usage_native_responses (
	session TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL,
	input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
	PRIMARY KEY(session,response)
);
CREATE INDEX IF NOT EXISTS usage_native_owner ON usage_native_responses(response,at,session);`),
	// 14: claude adjusted usage.
	ensureSql(
		"CREATE TABLE IF NOT EXISTS usage_claude_adjusted (key INTEGER PRIMARY KEY, at INTEGER NOT NULL)",
	),
	// 15: uploaded images and message refs.
	ensure((db) => {
		ensureCol(db, "messages", "image_refs", "TEXT");
		db.exec(
			"CREATE TABLE IF NOT EXISTS uploaded_images (id TEXT PRIMARY KEY, login TEXT NOT NULL, agent TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL)",
		);
	}),
	// 16: archive links retain short names.
	ensure((db) => {
		if (hasColumn(db, "agent_names", "agent_id")) return;
		db.exec(`CREATE TABLE agent_names (agent_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, base TEXT);
			INSERT OR IGNORE INTO agent_names(agent_id,name)
			SELECT id,name FROM (
				SELECT agent_id AS id,name,updated_at AS seen FROM identities WHERE name IS NOT NULL AND instr(name,'@')=0
				UNION ALL
				SELECT id,json_extract(binding,'$.name') AS name,json_extract(binding,'$.lastSeen') AS seen
				FROM session_history WHERE json_valid(binding)
				AND NOT (coalesce(json_extract(binding,'$.harness'),'') IN ('pi','omp') AND json_extract(binding,'$.meta.resumeKey') IS id)
			) WHERE name IS NOT NULL AND instr(id,'/') = 0
			ORDER BY seen DESC, id;`);
	}),
	// 17: clean up pi/OMP resume-key aliases from schema 16.
	`CREATE TEMP TABLE imported_name_aliases AS
	SELECT a.agent_id, a.name FROM agent_names a
	WHERE a.base IS NULL AND (
		EXISTS (SELECT 1 FROM session_history h WHERE h.id=a.agent_id AND json_valid(h.binding)
			AND json_extract(h.binding,'$.harness') IN ('pi','omp')
			AND json_extract(h.binding,'$.meta.resumeKey')=h.id)
		OR (instr(a.name,'@')>0 AND EXISTS
			(SELECT 1 FROM identities i WHERE i.agent_id=a.agent_id AND i.name=a.name))
	) AND NOT EXISTS (SELECT 1 FROM identities i WHERE i.agent_id=a.agent_id
			AND i.name=a.name AND instr(i.name,'@')=0);
	DELETE FROM agent_names WHERE agent_id IN (SELECT agent_id FROM imported_name_aliases);
	UPDATE agent_names AS a SET name=base
	WHERE a.name = a.base || '-2'
		AND EXISTS (SELECT 1 FROM imported_name_aliases h WHERE h.name=a.base
			AND a.agent_id GLOB substr(h.agent_id,1,instr(h.agent_id,':')) || 'pid:[0-9]*')
		AND NOT EXISTS (SELECT 1 FROM agent_names b WHERE b.agent_id!=a.agent_id AND (b.base=a.base OR b.name=a.base))
		AND NOT EXISTS (SELECT 1 FROM identities i WHERE i.agent_id=a.agent_id AND i.name IS NOT NULL AND instr(i.name,'@')=0);
	DROP TABLE imported_name_aliases;`,
	// 18: unspecified cache write tokens.
	ensureCols("usage_hourly", [
		["cache_write_unspecified", "INTEGER NOT NULL DEFAULT 0"],
	]),
	// 19: unspecified input tokens.
	ensureCols("usage_hourly", [
		["input_unspecified", "INTEGER NOT NULL DEFAULT 0"],
	]),
	// 20: context tier request receipts.
	`CREATE TABLE IF NOT EXISTS usage_context_requests (
		key INTEGER NOT NULL, ordinal INTEGER NOT NULL, hour INTEGER NOT NULL,
		harness TEXT NOT NULL, model TEXT NOT NULL, session TEXT NOT NULL,
		input INTEGER NOT NULL, cache_read INTEGER NOT NULL,
		cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
		output INTEGER NOT NULL, PRIMARY KEY(key, ordinal)
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS usage_context_requests_hour ON usage_context_requests(hour);
	CREATE INDEX IF NOT EXISTS usage_context_requests_session ON usage_context_requests(harness, session);
	UPDATE usage_files SET state=json_set(state,'$.claudeContextReplay',1)
	WHERE harness='claude' AND json_valid(state) AND session IN (
		SELECT session FROM usage_hourly WHERE harness='claude' AND model LIKE '%haiku-5-5%'
	);`,
	// 21: outgoing previews and media budget.
	`CREATE TABLE IF NOT EXISTS outgoing_previews (
		agent TEXT NOT NULL, message_id TEXT NOT NULL, upload TEXT NOT NULL, ref TEXT NOT NULL,
		published INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent, message_id, upload)
	);
	CREATE INDEX IF NOT EXISTS outgoing_previews_message ON outgoing_previews(message_id);
	CREATE TABLE IF NOT EXISTS outgoing_media(agent TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(agent,digest));` +
		["INSERT", "UPDATE OF state"]
			.map(
				(event, index) => `
		CREATE TRIGGER IF NOT EXISTS publish_outgoing_preview_${index} AFTER ${event} ON receipts
		WHEN NEW.state IN ('sent','delivered','read','replied','acked','done','nacked')
		BEGIN
			UPDATE outgoing_previews SET published=1 WHERE agent=NEW.agent_id AND message_id=NEW.message_id AND published=0;
		END;`,
			)
			.join(""),
	// 22: search_state poll column.
	ensureCols("search_state", [["poll", "TEXT"]]),
	// 23: provider delivery tracking columns.
	ensureCols(
		"receipts",
		[
			["provider_thread", "TEXT"],
			["provider_input", "TEXT"],
			["provider_check_at", "INTEGER"],
		],
		"CREATE INDEX IF NOT EXISTS receipt_provider_checks ON receipts(provider_check_at) WHERE provider_check_at IS NOT NULL AND state IN ('sent','unknown');",
	),
	// 24: normalize unknown delivery state.
	`UPDATE receipts SET state = 'unknown', due_at = NULL WHERE state IN ('nacked','failed','refused') AND (
	  detail LIKE 'Delivery unknown:%'
	  OR detail LIKE 'Dirac did not confirm the whisper. Delivery is unknown.%'
	  OR detail = 'Pi could no longer confirm the message; delivery is unknown'
	);`,
	// 25: command approval push preference.
	ensureCols("push_subscriptions", [
		["command_approvals", "INTEGER NOT NULL DEFAULT 0"],
	]),
	// 26: queued_action column.
	ensure((db) => {
		if (hasColumn(db, "receipts", "queued_action")) return;
		db.exec(`ALTER TABLE receipts ADD COLUMN queued_action TEXT NOT NULL DEFAULT 'wait';
			UPDATE receipts SET queued_action='retry'
			WHERE state='queued' AND attempt>1 AND (
				detail LIKE 'push failed%' OR detail LIKE 'declined for now%' OR detail LIKE 'redelivering after%'
			);`);
	}),
	// 27: session sharing and reply proof columns.
	ensure((db) => {
		ensureCol(db, "approvals", "conversation_key", "TEXT");
		addCols(db, "messages", [
			["origin_operator", "TEXT"],
			["reply_refs", "TEXT"],
		]);
		addCols(db, "receipts", [
			["sharing_revoked", "INTEGER NOT NULL DEFAULT 0"],
			["reply_operator", "TEXT"],
			["reply_revision", "INTEGER"],
			["proof_required", "INTEGER NOT NULL DEFAULT 0"],
		]);
	}),
	// 28: session sharing state.
	`CREATE TABLE IF NOT EXISTS session_sharing (
		session TEXT PRIMARY KEY, operator TEXT NOT NULL, shared INTEGER NOT NULL,
		revision INTEGER NOT NULL
	);`,
	// 29: ordered_done receipt column.
	ensureCols("receipts", [["ordered_done", "INTEGER NOT NULL DEFAULT 0"]]),
	// 30: Agent lineage, soft-archive, profiles, and project prefs.
	ensureSql(`CREATE TABLE IF NOT EXISTS agent_lineage (
	agent_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_lineage_parent ON agent_lineage(parent_id);
CREATE TABLE IF NOT EXISTS agent_archives (
	agent_id TEXT PRIMARY KEY, archived_at INTEGER NOT NULL, archived_by TEXT
);
CREATE TABLE IF NOT EXISTS agent_profiles (
	id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, harness TEXT, model TEXT, effort TEXT, mode TEXT,
	worktree INTEGER NOT NULL DEFAULT 0, copy_env INTEGER NOT NULL DEFAULT 1, tags TEXT NOT NULL DEFAULT '[]',
	prompt_prefix TEXT, setup_cmd TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_prefs (
	root TEXT PRIMARY KEY, default_profile_id TEXT, copy_env INTEGER NOT NULL DEFAULT 1,
	setup_cmd TEXT, updated_at INTEGER NOT NULL
);`),
	// 31: hot indexes for message creation ordering and sender lookups.
	ensureSql(`CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_id, created_at);`),
	// 32: turn checkpoints, commit attributions, and rolling agent summaries.
	ensureSql(`CREATE TABLE IF NOT EXISTS turn_checkpoints (
	id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, cwd TEXT NOT NULL,
	repo_root TEXT NOT NULL, turn_id TEXT, event_id TEXT, label TEXT, ref TEXT NOT NULL UNIQUE,
	commit_sha TEXT NOT NULL, tree_sha TEXT NOT NULL, head_sha TEXT, files_changed INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turn_checkpoints_agent ON turn_checkpoints(agent_id, created_at DESC);
CREATE TABLE IF NOT EXISTS commit_attributions (
	sha TEXT PRIMARY KEY, repo_root TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL,
	harness TEXT NOT NULL, machine TEXT NOT NULL, branch TEXT, turn_id TEXT, event_id TEXT,
	summary TEXT, recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS commit_attributions_agent ON commit_attributions(agent_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS commit_attributions_repo ON commit_attributions(repo_root, recorded_at DESC);
CREATE TABLE IF NOT EXISTS agent_summaries (
	agent_id TEXT PRIMARY KEY, summary TEXT NOT NULL, turn_id TEXT, updated_at INTEGER NOT NULL
);`),
	// 33: multi-agent bus rooms, swarm board members, and room messages.
	ensureSql(`CREATE TABLE IF NOT EXISTS rooms (
	slug TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT, kind TEXT NOT NULL DEFAULT 'room',
	created_by TEXT NOT NULL, created_by_name TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
	room_slug TEXT NOT NULL REFERENCES rooms(slug) ON DELETE CASCADE, member_id TEXT NOT NULL,
	member_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at INTEGER NOT NULL,
	last_read_seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (room_slug, member_id)
);
CREATE INDEX IF NOT EXISTS room_members_member ON room_members(member_id);
CREATE TABLE IF NOT EXISTS room_messages (
	id TEXT PRIMARY KEY, room_slug TEXT NOT NULL REFERENCES rooms(slug) ON DELETE CASCADE,
	seq INTEGER NOT NULL, from_id TEXT NOT NULL, from_name TEXT NOT NULL, from_harness TEXT,
	from_kind TEXT NOT NULL DEFAULT 'agent', body TEXT NOT NULL, mentions_json TEXT NOT NULL DEFAULT '[]',
	reply_to TEXT, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS room_messages_slug_seq ON room_messages(room_slug, seq);`),
	// 34: Bus task lanes, cron & heartbeat schedules, and workflow run logs.
	ensure((db) => {
		ensureCol(db, "messages", "payload_json", "TEXT");
		db.exec(`CREATE TABLE IF NOT EXISTS lanes (
	slug TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT, room_slug TEXT, created_by TEXT,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS lane_tasks (
	id TEXT PRIMARY KEY, lane_slug TEXT NOT NULL REFERENCES lanes(slug) ON DELETE CASCADE,
	title TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'pending',
	priority INTEGER NOT NULL DEFAULT 0, deps TEXT NOT NULL DEFAULT '[]', files TEXT NOT NULL DEFAULT '[]',
	owner_id TEXT, owner_name TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
	max_attempts INTEGER NOT NULL DEFAULT 3, result TEXT, error TEXT,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lane_tasks_claim ON lane_tasks(lane_slug, status, priority DESC, created_at ASC);
CREATE TABLE IF NOT EXISTS schedules (
	id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, expr TEXT, interval_sec INTEGER,
	target TEXT NOT NULL, prompt TEXT NOT NULL, skip_if_busy INTEGER NOT NULL DEFAULT 1,
	status TEXT NOT NULL DEFAULT 'active', next_run_at INTEGER, last_run_at INTEGER,
	last_status TEXT, last_error TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(status, next_run_at);
CREATE TABLE IF NOT EXISTS schedule_runs (
	id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
	started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL, detail TEXT
);
CREATE INDEX IF NOT EXISTS schedule_runs_sched ON schedule_runs(schedule_id, started_at DESC);
CREATE TABLE IF NOT EXISTS workflow_runs (
	id TEXT PRIMARY KEY, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL,
	exit_code INTEGER, stdout TEXT NOT NULL DEFAULT '', stderr TEXT NOT NULL DEFAULT '',
	started_at INTEGER NOT NULL, finished_at INTEGER, triggered_by TEXT
);
CREATE INDEX IF NOT EXISTS workflow_runs_at ON workflow_runs(started_at DESC);`);
	}),
	// 35 (M7): Universal HITL payloads & command deny/confirm guardrails.
	ensureSql(`CREATE TABLE IF NOT EXISTS hitl_requests (
	id TEXT PRIMARY KEY, message_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL,
	kind TEXT NOT NULL, title TEXT, body TEXT NOT NULL, payload_json TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending', answer_json TEXT, created_at INTEGER NOT NULL, answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS hitl_agent_status ON hitl_requests(agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS hitl_message ON hitl_requests(message_id);
CREATE TABLE IF NOT EXISTS command_rules (
	id TEXT PRIMARY KEY, pattern TEXT NOT NULL, match_type TEXT NOT NULL DEFAULT 'prefix',
	action TEXT NOT NULL, reason TEXT, enabled INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS command_rules_enabled ON command_rules(enabled, created_at);`),
	// 36: remove any pre-existing orphaned child rows left before foreign_keys = ON.
	ensureSql(`DELETE FROM room_members WHERE room_slug NOT IN (SELECT slug FROM rooms);
DELETE FROM room_messages WHERE room_slug NOT IN (SELECT slug FROM rooms);
DELETE FROM lane_tasks WHERE lane_slug NOT IN (SELECT slug FROM lanes);
DELETE FROM schedule_runs WHERE schedule_id NOT IN (SELECT id FROM schedules);`),
];

export const SCHEMA_VERSION = 1 + MIGRATIONS.length;

const str = String;
const num = Number;
const optStr = (v: unknown): string | null => (v != null ? str(v) : null);
const optNum = (v: unknown): number | null => (v != null ? num(v) : null);
const bool = (v: unknown, def = 0): boolean => num(v ?? def) === 1;
const oneOf = <T extends string, F = T>(
	v: unknown,
	allowed: readonly T[],
	fb: F,
): T | F => (allowed.includes(v as T) ? (v as T) : fb);
const jsonArr = (v: unknown): string[] =>
	JSON.parse(str(v || "[]")) as string[];
const jsonParse = <T>(v: unknown): T | null =>
	typeof v === "string" && v ? (JSON.parse(v) as T) : null;
const patchVal = <T>(next: T | undefined, prev: T): T =>
	next !== undefined ? next : prev;
const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

type FieldToken = { key: string; col: string; kind: string };
const specCache = new Map<string, FieldToken[]>();
function parseSpec(spec: string): FieldToken[] {
	let tokens = specCache.get(spec);
	if (!tokens) {
		tokens = spec.split(" ").map((raw) => {
			const [lhs, kind = "str"] = raw.split(":");
			const [key, col] = lhs!.includes("=")
				? (lhs!.split("=") as [string, string])
				: [lhs!, snake(lhs!)];
			return { key, col, kind };
		});
		specCache.set(spec, tokens);
	}
	return tokens;
}

function readRow<T>(spec: string, r: Row, extra?: Record<string, unknown>): T {
	const out: Record<string, unknown> = {};
	for (const { key, col, kind } of parseSpec(spec)) {
		const v = r[col];
		if (kind === "str") out[key] = str(v);
		else if (kind === "optStr") out[key] = optStr(v);
		else if (kind === "optU") {
			if (v != null) out[key] = str(v);
		} else if (kind === "num") out[key] = num(v);
		else if (kind === "num0") out[key] = num(v ?? 0);
		else if (kind === "num3") out[key] = num(v ?? 3);
		else if (kind === "optNum") out[key] = optNum(v);
		else if (kind === "bool") out[key] = bool(v);
		else if (kind === "bool1") out[key] = bool(v, 1);
		else if (kind === "arr") out[key] = jsonArr(v);
		else if (kind === "json") out[key] = jsonParse(v);
		else if (kind === "jsonReq") out[key] = JSON.parse(str(v));
		else if (kind.startsWith("enum(")) {
			const [opts, fb] = kind.slice(5, -1).split("|");
			out[key] = oneOf(v, opts!.split(","), fb === "" ? null : fb!);
		}
	}
	if (extra) Object.assign(out, extra);
	return out as T;
}

const encodeVals = (
	tokens: FieldToken[],
	src: Record<string, unknown>,
): SqlParam[] =>
	tokens.map(({ key, kind }) => {
		const v = src[key];
		if (kind === "json") return v != null ? JSON.stringify(v) : null;
		if (kind === "bool") return v ? 1 : 0;
		return (v ?? null) as SqlParam;
	});

function toMessage(r: Row): Message {
	const payload = jsonParse<HitlPayload>(r.payload_json);
	return {
		id: str(r.id),
		threadId: str(r.thread_id),
		fromId: str(r.from_id),
		fromName: str(r.from_name),
		to: str(r.to_spec),
		body: str(r.body),
		...(typeof r.image_refs === "string" && {
			imageRefs: jsonArr(r.image_refs),
		}),
		...(payload && { payload }),
		priority: r.priority as Message["priority"],
		replyTo: optStr(r.reply_to),
		expectReply: bool(r.expect_reply),
		createdAt: num(r.created_at),
		...(num(r.tracked) > 0 ? { tracked: num(r.tracked) as 1 | 2 } : {}),
	};
}

function toReceipt(r: Row, prefix = ""): Receipt {
	const g = (k: string) => r[`${prefix}${k}`];
	return {
		messageId: str(g("message_id")),
		agentId: str(g("agent_id")),
		agentName: str(g("agent_name")),
		state: g("state") as ReceiptState,
		...(g("ordered_done") === 1 && { orderedDone: true }),
		via: optStr(g("via")),
		detail: optStr(g("detail")),
		updatedAt: num(g("updated_at")),
		attempt: num(g("attempt") ?? 1) || 1,
		...(prefix ? {} : { result: optStr(g("result")) }),
	};
}

export type QueuedDeliveryAction = "wait" | "retry";
export interface PendingDelivery {
	receipt: Receipt;
	queuedAction: QueuedDeliveryAction;
	tracked: 1 | 2;
	createdAt: number;
	dueAt: number | null;
	deliveredGen: string | null;
	ackedAt: number | null;
	resumeKey: string | null;
}
const toPending = (r: Row): PendingDelivery => ({
	receipt: toReceipt(r),
	queuedAction: r.queued_action as QueuedDeliveryAction,
	tracked: num(r.tracked) as 1 | 2,
	createdAt: num(r.created_at),
	dueAt: optNum(r.due_at),
	deliveredGen: optStr(r.delivered_gen),
	ackedAt: optNum(r.acked_at),
	resumeKey: optStr(r.resume_key),
});

const FINAL_SQL = `(${Array.from(FINAL_STATES, (s) => `'${s}'`).join(", ")})`;
const IN_CONVERSATION = "(? = 0 OR r.resume_key IS NULL OR r.resume_key = ?)";
const scopeArgs = (scope?: string | null): [number, string | null] => [
	num(scope !== undefined),
	scope ?? null,
];
const PENDING_SELECT = `SELECT r.*, m.tracked, m.created_at FROM receipts r JOIN messages m ON m.id = r.message_id WHERE m.tracked > 0 AND r.sharing_revoked = 0 AND r.state NOT IN ${FINAL_SQL}`;

interface SavedIdentity {
	name: string | null;
	tags: string[];
	activity: string | null;
	inbound: Agent["inbound"] | null;
}

const READ = {
	pool: "nodeId name login:optStr verdict:enum(deny|allow) at:num",
	audit: "at:num principal op target:optStr detail:optStr ok:bool",
	tracked: "messageId machineId targets:arr sig until:num",
	peer: "machineId name node:optStr dnsName:optStr port:optNum allowed:bool pulsarVersion:optStr fedProtocol:json lastSeen:num",
	prefs:
		"root defaultProfileId:optStr copyEnv:bool setupCmd:optStr updatedAt:num",
	profile:
		"id name harness:optStr model:optStr effort:optStr mode:optStr worktree:bool copyEnv:bool tags:arr promptPrefix:optStr setupCmd:optStr updatedAt:num",
	cp: "id agentId agentName cwd repoRoot turnId:optU eventId:optU label:optU headSha:optU ref commitSha treeSha filesChanged:num createdAt:num",
	attr: "sha repoRoot agentId agentName harness machine branch:optU turnId:optU eventId:optU summary:optU recordedAt:num",
	outbox:
		"peer=peer_machine messageId targetIds:arr attempts:num nextAttemptAt:num lastError:optStr createdAt:num expiresAt:num sender:optStr",
	room: "slug title goal:optStr kind:enum(swarm,committee|room) createdBy createdByName archived:bool createdAt:num updatedAt:num",
	member:
		"roomSlug memberId memberName role:enum(coordinator,worker,verifier,monitor,operator|member) joinedAt:num lastReadSeq:num",
	roomMsg:
		"id roomSlug seq:num fromId fromName fromHarness:optStr fromKind:enum(operator,system|agent) body mentions=mentions_json:arr replyTo:optStr pinned:bool createdAt:num",
	lane: "slug title goal:optStr roomSlug:optStr createdBy:optStr createdAt:num updatedAt:num archivedAt:optNum",
	task: "id laneSlug title description:optStr status:enum(claimed,done,failed,cancelled|pending) priority:num0 deps:arr files:arr ownerId:optStr ownerName:optStr leaseUntil:optNum attempts:num0 maxAttempts:num3 result:optStr error:optStr createdAt:num updatedAt:num",
	sched:
		"id name kind:enum(heartbeat|cron) expr:optStr intervalSec:optNum target prompt skipIfBusy:bool1 status:enum(paused|active) nextRunAt:optNum lastRunAt:optNum lastStatus:enum(ok,skipped,error|) lastError:optStr createdBy:optStr createdAt:num updatedAt:num",
	schedRun:
		"id scheduleId startedAt:num finishedAt:optNum status detail:optStr",
	hitl: "id messageId agentId agentName kind:enum(visual,secret|choices) title:optStr body payload=payload_json:jsonReq status:enum(answered,dismissed,expired|pending) answer=answer_json:json createdAt:num answeredAt:optNum",
	rule: "id pattern match=match_type:enum(regex,contains|prefix) action:enum(deny,allow|confirm) reason:optStr enabled:bool1 createdAt:num updatedAt:num",
} as const;

const toRoom = (r: Row) => readRow<StoredRoom>(READ.room, r);
const toRoomMember = (r: Row) => readRow<RoomMemberInfo>(READ.member, r);
const toRoomMessage = (r: Row) => readRow<RoomMessageInfo>(READ.roomMsg, r);
const toCheckpoint = (r: Row) => readRow<StoredCheckpoint>(READ.cp, r);
const toProfile = (r: Row) => readRow<AgentProfile>(READ.profile, r);
const toOutbox = (r: Row) => readRow<OutboxEntry>(READ.outbox, r);
const toLaneTask = (r: Row) => readRow<LaneTaskInfo>(READ.task, r);
const toSchedule = (r: Row) => readRow<ScheduleInfo>(READ.sched, r);
const toHitlRequest = (r: Row) => readRow<HitlRequestInfo>(READ.hitl, r);
const toCommandRule = (r: Row) => readRow<CommandRule>(READ.rule, r);
const toAttribution = (r: Row) =>
	readRow<AttributionRow>(READ.attr, r, { shortSha: str(r.sha).slice(0, 8) });
function toWorkflowRun(r: Row): WorkflowRunInfo {
	const parsed = safeJsonParse<unknown>(r.args);
	return {
		id: str(r.id),
		name: str(r.name),
		args:
			parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {},
		status: oneOf(r.status, ["ok", "error", "timeout"], "running"),
		exitCode: optNum(r.exit_code),
		stdout: str(r.stdout ?? ""),
		stderr: str(r.stderr ?? ""),
		startedAt: num(r.started_at),
		finishedAt: optNum(r.finished_at),
		triggeredBy: optStr(r.triggered_by),
	};
}

export class Store {
	readonly db: DatabaseSyncType;
	readonly path: string;

	private closed = false;
	private machine: string | null = null;
	private writes = 0;
	private viewVersionCounter = 0;
	private stmts = new Map<string, StatementSync>();
	private lineageCache: Map<string, AgentLineage> | null = null;
	private archivesCache: Set<string> | null = null;
	private summariesCache: Map<string, string> | null = null;
	private fullInboxesCache: {
		writes: number;
		cap: number;
		result: Set<string>;
	} | null = null;
	private outboxSending = new Set<string>();

	private stmt(sql: string): StatementSync {
		let s = this.stmts.get(sql);
		if (!s) {
			s = this.db.prepare(sql);
			this.stmts.set(sql, s);
		}
		return s;
	}

	run(sql: string, ...args: SqlParam[]) {
		return this.stmt(sql).run(...args);
	}
	one(sql: string, ...args: SqlParam[]): Row | undefined {
		return this.stmt(sql).get(...args) as Row | undefined;
	}
	all(sql: string, ...args: SqlParam[]): Row[] {
		return this.stmt(sql).all(...args) as Row[];
	}
	mapOne<T>(sql: string, map: (r: Row) => T, ...args: SqlParam[]): T | null {
		const row = this.one(sql, ...args);
		return row ? map(row) : null;
	}
	mapAll<T>(sql: string, map: (r: Row) => T, ...args: SqlParam[]) {
		return this.all(sql, ...args).map(map);
	}
	changes(sql: string, ...args: SqlParam[]) {
		return num(this.stmt(sql).run(...args).changes) > 0;
	}
	private getBy<T>(
		table: string,
		where: string,
		map: (r: Row) => T,
		...args: SqlParam[]
	) {
		return this.mapOne(
			`SELECT * FROM ${table} WHERE ${where} LIMIT 1`,
			map,
			...args,
		);
	}
	private listBy<T>(
		table: string,
		tail: string,
		map: (r: Row) => T,
		...args: SqlParam[]
	) {
		return this.mapAll(
			`SELECT * FROM ${table}${tail ? ` ${tail}` : ""}`,
			map,
			...args,
		);
	}
	private col(table: string, col: string, where: string, ...args: SqlParam[]) {
		return this.one(`SELECT ${col} AS v FROM ${table} WHERE ${where}`, ...args)
			?.v;
	}
	private setCols(
		table: string,
		sets: string,
		where: string,
		...args: SqlParam[]
	) {
		return this.changes(`UPDATE ${table} SET ${sets} WHERE ${where}`, ...args);
	}
	private del(table: string, where: string, ...args: SqlParam[]) {
		return this.changes(`DELETE FROM ${table} WHERE ${where}`, ...args);
	}
	private put(
		table: string,
		src: Record<string, unknown>,
		spec: string,
		opts?: {
			or?: "IGNORE" | "REPLACE";
			conflict?: string;
			update?: string;
			extraSet?: string;
		},
	) {
		const tokens = parseSpec(spec);
		const cols = tokens.map((t) => t.col);
		let tail = "";
		if (opts?.conflict) {
			const updCols =
				opts.update === ""
					? []
					: opts.update
						? parseSpec(opts.update).map((t) => t.col)
						: cols;
			const sets = updCols.map((c) => `${c}=excluded.${c}`);
			if (opts.extraSet) sets.push(opts.extraSet);
			tail = ` ON CONFLICT(${opts.conflict}) DO UPDATE SET ${sets.join(",")}`;
		}
		return this.stmt(
			`INSERT${opts?.or ? ` OR ${opts.or}` : ""} INTO ${table}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})${tail}`,
		).run(...encodeVals(tokens, src));
	}
	private patchFrom(
		table: string,
		cur: Record<string, unknown>,
		patch: Record<string, unknown>,
		spec: string,
		where: string,
		...args: SqlParam[]
	) {
		const tokens = parseSpec(spec);
		const merged: Record<string, unknown> = {};
		for (const { key } of tokens) merged[key] = patchVal(patch[key], cur[key]);
		return this.changes(
			`UPDATE ${table} SET ${tokens.map((t) => `${t.col}=?`).join(",")} WHERE ${where}`,
			...encodeVals(tokens, merged),
			...args,
		);
	}

	get messageWrites(): number {
		return this.writes;
	}
	get viewVersion(): number {
		return this.writes + this.viewVersionCounter;
	}

	constructor(path: string) {
		this.path = path;
		this.db = new DatabaseSync(path);
		this.db.exec(PRAGMAS);
		this.migrate();
		this.run(
			"INSERT OR IGNORE INTO meta (key, value) VALUES ('machine_id', ?)",
			randomUUID(),
		);
	}

	async secure(): Promise<void> {
		if (this.path === ":memory:" || this.path === "") return;
		await Promise.all(
			["", "-wal", "-shm"].map((s) =>
				chmod(`${this.path}${s}`, 0o600).catch((e) => {
					if ((e as NodeJS.ErrnoException).code !== "ENOENT")
						daemonLog(`chmod ${this.path}${s}: ${(e as Error).message}`);
				}),
			),
		);
	}

	version() {
		return num(this.one("PRAGMA user_version")?.user_version ?? 0);
	}

	private migrate() {
		while (this.version() < SCHEMA_VERSION) {
			this.transaction(() => {
				const cur = this.version();
				if (cur === 0) this.db.exec(`${SCHEMA_V1}\nPRAGMA user_version = 1`);
				else if (cur < SCHEMA_VERSION) {
					const step = MIGRATIONS[cur - 1]!;
					if (typeof step === "string") this.db.exec(step);
					else step.ensure(this.db);
					this.db.exec(`PRAGMA user_version = ${cur + 1}`);
				}
			});
		}
		const ensures = MIGRATIONS.filter(
			(m): m is EnsureStep => typeof m !== "string",
		);
		if (ensures.length && this.version() >= SCHEMA_VERSION)
			this.transaction(() => {
				for (const m of ensures) m.ensure(this.db);
			});
	}

	metaGet(key: string) {
		return optStr(this.col("meta", "value", "key = ?", key));
	}
	poolMembers() {
		return this.listBy("pool_members", "ORDER BY name", (r) =>
			readRow<PoolMemberRow>(READ.pool, r),
		);
	}
	setPoolMember(m: PoolMemberRow) {
		this.put("pool_members", { ...m }, "nodeId name login verdict at", {
			conflict: "node_id",
		});
	}
	removePoolMember(nodeId: string) {
		this.del("pool_members", "node_id = ?", nodeId);
	}
	receiptIdsWithPrefix(messageId: string, prefix: string): Set<string> {
		return new Set(
			this.all(
				"SELECT agent_id FROM receipts WHERE message_id = ? AND agent_id >= ? AND agent_id < ?",
				messageId,
				prefix,
				`${prefix}\uffff`,
			).map((r) => str(r.agent_id)),
		);
	}
	removePeer(machineId: string) {
		this.del("peers", "machine_id = ?", machineId);
	}
	machineId(): string {
		if (!this.machine)
			this.machine = str(this.col("meta", "value", "key = 'machine_id'"));
		return this.machine;
	}

	close() {
		this.closed = true;
		this.stmts.clear();
		this.lineageCache =
			this.archivesCache =
			this.summariesCache =
			this.fullInboxesCache =
				null;
		this.viewVersionCounter++;
		this.db.close();
	}

	transaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const res = fn();
			this.db.exec("COMMIT");
			return res;
		} catch (e) {
			try {
				this.db.exec("ROLLBACK");
			} catch {}
			throw e;
		}
	}

	addMessage(
		m: Message,
		opts: {
			originMachine?: string | null;
			originOperator?: string | null;
			receivedAt?: number;
			replyRefs?: Record<string, string>;
		} = {},
	): boolean {
		this.writes++;
		return (
			num(
				this.put(
					"messages",
					{
						...m,
						expectReply: m.expectReply ? 1 : 0,
						tracked: m.tracked ?? 0,
						originMachine: opts.originMachine ?? null,
						receivedAt: opts.receivedAt ?? m.createdAt,
						replyRefs: opts.replyRefs ?? null,
						originOperator: opts.originOperator ?? null,
					},
					"id threadId fromId fromName to=to_spec body priority replyTo expectReply createdAt originMachine receivedAt tracked imageRefs:json replyRefs:json originOperator payload=payload_json:json",
					{ or: "IGNORE" },
				).changes,
			) > 0
		);
	}
	addAddressedMessage(message: Message, recipients: string[]) {
		return this.addMessage(message, {
			replyRefs: Object.fromEntries(recipients.map((id) => [id, randomUUID()])),
		});
	}
	revokeSessionDeliveries(agentId: string) {
		this.writes++;
		this.run(
			`INSERT OR IGNORE INTO receipts(message_id,agent_id,agent_name,state,updated_at,sharing_revoked) SELECT m.id, path.key, path.key, 'withdrawn', ?, 1 FROM messages m, json_each(m.reply_refs) path WHERE (m.from_id=? OR path.key=?) AND NOT EXISTS (SELECT 1 FROM receipts WHERE message_id=m.id AND agent_id=path.key)`,
			Date.now(),
			agentId,
			agentId,
		);
		this.setCols(
			"receipts",
			"sharing_revoked=1,state=CASE WHEN state IN ('queued','held') THEN 'withdrawn' ELSE state END,due_at=NULL",
			"agent_id=? OR message_id IN (SELECT id FROM messages WHERE from_id=?)",
			agentId,
			agentId,
		);
	}
	deliveryRevoked(messageId: string, agentId: string) {
		return (
			this.col(
				"receipts",
				"sharing_revoked",
				"message_id=? AND agent_id=?",
				messageId,
				agentId,
			) === 1
		);
	}
	requireReplyProof(
		messageId: string,
		agentId: string,
		revision?: number,
		operator?: string | null,
	) {
		this.setCols(
			"receipts",
			"proof_required=1,reply_revision=?,reply_operator=?",
			"message_id=? AND agent_id=? AND proof_required=0",
			revision ?? null,
			operator ?? null,
			messageId,
			agentId,
		);
	}
	replyGrant(messageId: string, agentId: string) {
		const row = this.one(
			"SELECT proof_required, reply_revision, reply_operator FROM receipts WHERE message_id=? AND agent_id=?",
			messageId,
			agentId,
		);
		return {
			required: row?.proof_required === 1,
			operator: optStr(row?.reply_operator),
			revision: optNum(row?.reply_revision),
		};
	}
	originOperator(messageId: string) {
		return optStr(this.col("messages", "origin_operator", "id=?", messageId));
	}
	replyRefs(messageId: string) {
		return jsonParse<Record<string, string>>(
			this.col("messages", "reply_refs", "id=?", messageId),
		);
	}
	saveUploadedImage(
		id: string,
		login: string,
		agent: string,
		image: UploadedImage,
	) {
		this.put(
			"uploaded_images",
			{ id, login, agent, ...image },
			"id login agent path mimeType size sha256 expiresAt=expires",
		);
	}
	uploadedImages(
		ids: string[],
		login: string,
		agent: string,
		now = Date.now(),
	): UploadedImage[] | null {
		const q = this.stmt(
			"SELECT path,mime_type AS mimeType,size,sha256,expires AS expiresAt FROM uploaded_images WHERE id=? AND login=? AND agent=? AND expires>?",
		);
		const images: UploadedImage[] = [];
		for (const id of ids) {
			const img = q.get(id, login, agent, now) as unknown as
				| UploadedImage
				| undefined;
			if (!img) return null;
			images.push(img);
		}
		return images;
	}
	reserveOutgoingMedia(agent: string, digest: string, bytes: number): boolean {
		this.run(
			`INSERT OR IGNORE INTO outgoing_media(agent,digest,bytes) SELECT ?,?,? WHERE (SELECT count(*)<256 AND coalesce(sum(bytes),0)+? <= 33554432 FROM outgoing_media WHERE agent=?)`,
			agent,
			digest,
			bytes,
			bytes,
			agent,
		);
		return Boolean(
			this.one(
				"SELECT 1 FROM outgoing_media WHERE agent=? AND digest=? AND bytes=?",
				agent,
				digest,
				bytes,
			),
		);
	}
	saveOutgoingPreview(agent: string, messageId: string, ref: OutgoingPreview) {
		this.put(
			"outgoing_previews",
			{ agent, messageId, upload: ref.upload, ref },
			"agent messageId upload ref:json",
			{ or: "IGNORE" },
		);
	}
	outgoingPreviews(agent: string, messageId: string) {
		return this.mapAll(
			"SELECT ref FROM outgoing_previews WHERE agent=? AND message_id=? AND published=1 ORDER BY rowid",
			(row) => JSON.parse(str(row.ref)) as OutgoingPreview,
			agent,
			messageId,
		);
	}
	getMessage(id: string) {
		return this.getBy("messages", "id = ?", toMessage, id);
	}

	setReceipt(
		r: Receipt,
		resumeKey?: string | null,
		queuedAction: QueuedDeliveryAction = "wait",
	): boolean {
		this.writes++;
		return this.changes(
			`INSERT INTO receipts (message_id, agent_id, agent_name, state, via, detail, updated_at, attempt, result, resume_key, queued_action, ordered_done)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, COALESCE(?8, 1), ?9, ?10, ?11, ?12)
			 ON CONFLICT(message_id, agent_id) DO UPDATE SET
			   state = excluded.state, via = COALESCE(excluded.via, receipts.via),
			   detail = excluded.detail, updated_at = excluded.updated_at, ordered_done = excluded.ordered_done, queued_action = excluded.queued_action,
			   attempt = COALESCE(?8, receipts.attempt),
			   result = COALESCE(excluded.result, receipts.result),
			   resume_key = COALESCE(receipts.resume_key, excluded.resume_key),
			   provider_thread = CASE WHEN COALESCE(?8, receipts.attempt) > receipts.attempt THEN NULL ELSE receipts.provider_thread END,
			   provider_input = CASE WHEN COALESCE(?8, receipts.attempt) > receipts.attempt THEN NULL ELSE receipts.provider_input END,
			   provider_check_at = CASE WHEN COALESCE(?8, receipts.attempt) > receipts.attempt THEN NULL ELSE receipts.provider_check_at END
			 WHERE receipts.sharing_revoked=0 AND ((receipts.state <> 'unknown' AND COALESCE(?8, receipts.attempt) > receipts.attempt)
			   OR (receipts.state = 'replied' AND excluded.state = 'done' AND COALESCE(?8, receipts.attempt) = receipts.attempt)
			   OR (receipts.state = 'unknown' AND COALESCE(?8, receipts.attempt) = receipts.attempt
			     AND excluded.state IN ('delivered', 'read', 'acked', 'replied', 'done')
			     AND excluded.updated_at >= receipts.updated_at)
			   OR (COALESCE(?8, receipts.attempt) = receipts.attempt AND receipts.state NOT IN ${FINAL_SQL}
			     AND (excluded.state <> 'unknown' OR receipts.state IN ('queued', 'sent', 'held', 'failed'))
			     AND NOT (receipts.state = 'acked' AND excluded.state IN ('sent', 'delivered', 'read'))))`,
			r.messageId,
			r.agentId,
			r.agentName,
			r.state,
			r.via,
			r.detail,
			r.updatedAt,
			r.attempt ?? null,
			r.result ?? null,
			resumeKey ?? null,
			queuedAction,
			num(r.orderedDone === true),
		);
	}

	reserveProviderDelivery(
		messageId: string,
		agentId: string,
		identity: ProviderDelivery | null,
	) {
		if (!identity) {
			this.setCols(
				"receipts",
				"state='queued',via=NULL,provider_thread=NULL,provider_input=NULL,provider_check_at=NULL",
				"message_id=? AND agent_id=? AND via='codex-queue-pending'",
				messageId,
				agentId,
			);
			return true;
		}
		return this.setCols(
			"receipts",
			"state='sent',via='codex-queue-pending',due_at=NULL,provider_thread=?,provider_input=?,provider_check_at=?",
			"message_id=? AND agent_id=? AND state IN ('queued','sent') AND provider_input IS NULL",
			identity.threadId,
			identity.inputId,
			Date.now() + 15_000,
			messageId,
			agentId,
		);
	}
	dueProviderDeliveries(now: number) {
		return this.mapAll(
			`SELECT r.*, COALESCE(m.received_at, m.created_at) AS created_at FROM receipts r JOIN messages m ON m.id=r.message_id WHERE provider_check_at <= ? AND state IN ('sent','unknown') ORDER BY provider_check_at LIMIT 4`,
			(row) => ({
				receipt: toReceipt(row),
				createdAt: num(row.created_at),
				identity: {
					threadId: str(row.provider_thread),
					inputId: str(row.provider_input),
				},
			}),
			now,
		);
	}
	recheckProviderDelivery(
		r: Receipt,
		identity: ProviderDelivery,
		at: number | null,
	) {
		this.setCols(
			"receipts",
			"provider_check_at=?",
			"message_id=? AND agent_id=? AND provider_thread=? AND provider_input=? AND state IN ('sent','unknown')",
			at,
			r.messageId,
			r.agentId,
			identity.threadId,
			identity.inputId,
		);
	}
	confirmProviderDelivery(r: Receipt, identity: ProviderDelivery, now: number) {
		return this.setCols(
			"receipts",
			"state='delivered',via='codex-queue-consumed',detail=NULL,updated_at=?,provider_check_at=NULL,due_at=NULL",
			"message_id=? AND agent_id=? AND provider_thread=? AND provider_input=? AND state IN ('sent','unknown')",
			now,
			r.messageId,
			r.agentId,
			identity.threadId,
			identity.inputId,
		);
	}
	recoverNativeHookReceipts() {
		this.setCols(
			"receipts",
			"state='unknown',due_at=NULL,detail=?,updated_at=?",
			"state = 'sent' AND via IN ('native-hook','native-wake','codex-queue-pending') AND (instr(agent_id, '/') = 0 OR (instr(agent_id, ':') BETWEEN 1 AND instr(agent_id, '/') - 1 AND substr(agent_id, instr(agent_id, '/'), 5) = '/sub:'))",
			"Delivery unknown: the daemon restarted before the native session confirmed submission.",
			Date.now(),
		);
	}
	forceReceipt(r: Receipt) {
		this.writes++;
		this.setCols(
			"receipts",
			"state=?,via=COALESCE(?,via),detail=?,updated_at=?,attempt=COALESCE(?,attempt),result=COALESCE(?,result)",
			"message_id = ? AND agent_id = ?",
			r.state,
			r.via,
			r.detail,
			r.updatedAt,
			r.attempt ?? null,
			r.result ?? null,
			r.messageId,
			r.agentId,
		);
	}
	setTracked(messageId: string, level: 0 | 1 | 2) {
		this.setCols("messages", "tracked=?", "id=?", level, messageId);
	}
	receipt(messageId: string, agentId: string) {
		return this.getBy(
			"receipts",
			"message_id = ? AND agent_id = ?",
			(r) => toReceipt(r),
			messageId,
			agentId,
		);
	}

	reserveAcpSteer(
		message: string,
		agent: string,
		owner: string,
		harness: "pi" | "dirac",
	): boolean {
		const via = harness === "pi" ? PI_STEER_OWNED : ACP_STEER_OWNED;
		const now = Date.now();
		const detail =
			harness === "pi"
				? "Waiting for Pi to consume the message"
				: "Waiting for Dirac to confirm the whisper";
		const changed = this.setCols(
			"receipts",
			"via=?,delivered_gen=?,due_at=?,detail=?,updated_at=?",
			"message_id = ? AND agent_id = ? AND state = 'sent' AND EXISTS (SELECT 1 FROM messages WHERE id = receipts.message_id AND priority = 'urgent') AND (via = 'extension' OR (via = ? AND delivered_gen = ?))",
			via,
			owner,
			now + 5_000,
			detail,
			now,
			message,
			agent,
			via,
			owner,
		);
		if (changed) this.writes++;
		return changed;
	}
	acpSteerOwner(message: string, agent: string) {
		return optStr(
			this.col(
				"receipts",
				"delivered_gen",
				"message_id = ? AND agent_id = ? AND state = 'sent' AND via IN (?,?)",
				message,
				agent,
				PI_STEER_OWNED,
				ACP_STEER_OWNED,
			),
		);
	}
	pendingAcpSteers(now: number): { receipt: Receipt; owner: string }[] {
		return this.listBy(
			"receipts",
			"WHERE due_at <= ? AND state = 'sent' AND via IN (?,?) ORDER BY due_at LIMIT 200",
			(row) => ({
				receipt: toReceipt(row),
				owner: str(row.delivered_gen ?? ""),
			}),
			now,
			PI_STEER_OWNED,
			ACP_STEER_OWNED,
		);
	}
	receiptResumeKey(messageId: string, agentId: string) {
		return optStr(
			this.col(
				"receipts",
				"resume_key",
				"message_id = ? AND agent_id = ?",
				messageId,
				agentId,
			),
		);
	}
	waitingByResumeKey(key: string) {
		return this.all(
			"SELECT message_id AS messageId, agent_id AS agentId FROM receipts WHERE resume_key = ? AND state IN ('queued', 'held')",
			key,
		) as unknown as Pick<Receipt, "messageId" | "agentId">[];
	}
	pendingDelivery(messageId: string, agentId: string) {
		return this.mapOne(
			`${PENDING_SELECT} AND r.message_id = ? AND r.agent_id = ?`,
			toPending,
			messageId,
			agentId,
		);
	}
	pendingFor(agentId: string) {
		return this.mapAll(
			`${PENDING_SELECT} AND r.agent_id = ? ORDER BY m.created_at, m.rowid`,
			toPending,
			agentId,
		);
	}
	pendingByResumeKey(key: string) {
		return this.mapAll(
			`${PENDING_SELECT} AND r.resume_key = ? ORDER BY m.created_at, m.rowid`,
			toPending,
			key,
		);
	}
	dueDeliveries(now: number, limit = 200) {
		return this.mapAll(
			`${PENDING_SELECT} AND r.due_at IS NOT NULL AND r.due_at <= ? ORDER BY r.due_at, m.created_at, m.rowid LIMIT ?`,
			toPending,
			now,
			limit,
		);
	}
	clearFinalDue() {
		this.setCols(
			"receipts",
			"due_at = NULL",
			`due_at IS NOT NULL AND state IN ${FINAL_SQL}`,
		);
	}

	setDelivery(
		messageId: string,
		agentId: string,
		f: {
			dueAt?: number | null;
			queuedAction?: QueuedDeliveryAction;
			deliveredGen?: string | null;
			ackedAt?: number | null;
			resumeKey?: string | null;
		},
	) {
		const cols: string[] = [];
		const vals: SqlParam[] = [];
		for (const k of [
			"dueAt",
			"queuedAction",
			"deliveredGen",
			"ackedAt",
			"resumeKey",
		] as const)
			if (f[k] !== undefined) {
				cols.push(`${snake(k)}=?`);
				vals.push(f[k]!);
			}
		if (cols.length)
			this.setCols(
				"receipts",
				cols.join(","),
				"message_id = ? AND agent_id = ?",
				...vals,
				messageId,
				agentId,
			);
	}
	moveReceipt(
		messageId: string,
		fromAgentId: string,
		toAgentId: string,
		toName: string,
	) {
		this.writes++;
		this.run(
			"UPDATE OR IGNORE receipts SET agent_id = ?, agent_name = ? WHERE message_id = ? AND agent_id = ?",
			toAgentId,
			toName,
			messageId,
			fromAgentId,
		);
	}
	receiptsFor(messageId: string) {
		return this.listBy(
			"receipts",
			"WHERE message_id = ?",
			(r) => toReceipt(r),
			messageId,
		);
	}
	receiptPage(
		messageId: string,
		state: ReceiptState | null,
		offset: number,
		limit: number,
	) {
		return this.listBy(
			"receipts",
			`WHERE message_id = ?${state ? " AND state = ?" : ""} ORDER BY agent_name, agent_id LIMIT ? OFFSET ?`,
			(r) => toReceipt(r),
			messageId,
			...(state ? [state] : []),
			limit,
			offset,
		);
	}
	fullInboxes(cap: number): Set<string> {
		if (
			this.fullInboxesCache?.writes === this.writes &&
			this.fullInboxesCache.cap === cap
		)
			return this.fullInboxesCache.result;
		const result = new Set(
			this.all(
				"SELECT agent_id FROM receipts WHERE state = 'queued' GROUP BY agent_id HAVING COUNT(*) >= ?",
				cap,
			).map((r) => str(r.agent_id)),
		);
		this.fullInboxesCache = { writes: this.writes, cap, result };
		return result;
	}

	metaByPrefix(prefix: string) {
		return this.mapAll(
			"SELECT key, value FROM meta WHERE key >= ? AND key < ?",
			(r) => ({ key: str(r.key), value: str(r.value) }),
			prefix,
			`${prefix}\uffff`,
		);
	}
	metaSet(key: string, value: string) {
		this.put("meta", { key, value }, "key value", {
			conflict: "key",
			update: "value",
		});
	}
	metaSetOnce(key: string, value: string) {
		return this.changes(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
			key,
			value,
		);
	}
	metaDelete(key: string) {
		this.del("meta", "key = ?", key);
	}
	audit(row: {
		principal: string;
		op: string;
		target: string | null;
		detail: string | null;
		ok: boolean;
		at?: number;
	}) {
		this.put(
			"audit",
			{ ...row, at: row.at ?? Date.now() },
			"at principal op target detail ok:bool",
		);
	}
	auditLog(limit = 50) {
		return this.listBy(
			"audit",
			"ORDER BY id DESC LIMIT ?",
			(r) => readRow<AuditRow>(READ.audit, r),
			limit,
		);
	}

	receiptTotals(messageId: string): Partial<Record<ReceiptState, number>> {
		const totals: Partial<Record<ReceiptState, number>> = {};
		for (const r of this.all(
			"SELECT state, COUNT(*) AS n FROM receipts WHERE message_id = ? GROUP BY state",
			messageId,
		))
			totals[r.state as ReceiptState] = num(r.n);
		return totals;
	}
	fromHumansTo(agentId: string, limit = 5) {
		return this.mapAll(
			`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND (m.from_id LIKE 'user:%' OR m.from_id LIKE '%/user:%') ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
			toMessage,
			agentId,
			limit,
		);
	}
	confirmTranscriptDelivery(
		agentId: string,
		messageId: string,
		attempt: number,
	) {
		if (
			this.setCols(
				"receipts",
				"state='delivered',updated_at=?",
				"agent_id = ? AND message_id = ? AND attempt = ? AND state = 'sent' AND (via IS NULL OR via NOT IN (?, ?))",
				Date.now(),
				agentId,
				messageId,
				attempt,
				PI_STEER_OWNED,
				ACP_STEER_OWNED,
			)
		)
			this.writes++;
	}
	unread(
		agentId: string,
		limit = 50,
		after?: Pick<Message, "createdAt" | "id">,
		scope?: string | null,
	) {
		return this.mapAll(
			`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND r.state = 'queued' AND ${IN_CONVERSATION} AND (? IS NULL OR (m.created_at, m.rowid) > (SELECT created_at, rowid FROM messages WHERE id = ? AND created_at = ?)) ORDER BY m.created_at, m.rowid LIMIT ?`,
			toMessage,
			agentId,
			...scopeArgs(scope),
			after?.id ?? null,
			after?.id ?? null,
			after?.createdAt ?? null,
			limit,
		);
	}
	unreadCount(agentId: string, scope?: string | null) {
		return num(
			this.one(
				`SELECT COUNT(*) AS n FROM receipts r WHERE agent_id = ? AND state = 'queued' AND ${IN_CONVERSATION}`,
				agentId,
				...scopeArgs(scope),
			)!.n,
		);
	}
	markRead(agentId: string, messageIds: string[], now: number) {
		this.writes++;
		const s = this.stmt(
			"UPDATE receipts SET state = 'read', updated_at = ? WHERE agent_id = ? AND message_id = ? AND state IN ('queued', 'delivered', 'held')",
		);
		for (const id of messageIds) s.run(now, agentId, id);
	}
	markReplied(agentId: string, messageId: string, now: number) {
		this.writes++;
		this.setCols(
			"receipts",
			"state='replied',updated_at=?",
			"agent_id = ? AND message_id = ? AND state <> 'done'",
			now,
			agentId,
			messageId,
		);
	}
	held(agentId: string, scope?: string | null) {
		return this.mapAll(
			`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND r.state = 'held' AND ${IN_CONVERSATION} ORDER BY m.created_at, m.rowid`,
			toMessage,
			agentId,
			...scopeArgs(scope),
		);
	}
	queueFor(agentId: string, limit = 200, scope?: string | null) {
		return this.mapAll(
			`SELECT m.*, r.message_id AS r_message_id, r.agent_id AS r_agent_id, r.agent_name AS r_agent_name, r.state AS r_state, r.via AS r_via, r.detail AS r_detail, r.updated_at AS r_updated_at, r.attempt AS r_attempt, r.due_at AS r_due_at, r.queued_action FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND r.state IN ('queued', 'held', 'sent') AND ${IN_CONVERSATION} ORDER BY m.created_at, m.rowid LIMIT ?`,
			(r) => ({
				message: toMessage(r),
				receipt: toReceipt(r, "r_"),
				dueAt: optNum(r.r_due_at),
				queuedAction: r.queued_action as QueuedDeliveryAction,
			}),
			agentId,
			...scopeArgs(scope),
			limit,
		);
	}
	withdrawReceipt(
		messageId: string,
		agentId: string,
		detail: string,
		now: number,
	) {
		this.writes++;
		return this.setCols(
			"receipts",
			"state='withdrawn',via='operator',detail=?,updated_at=?,due_at=NULL",
			"message_id = ? AND agent_id = ? AND state IN ('queued', 'held')",
			detail,
			now,
			messageId,
			agentId,
		);
	}
	setMessageBody(messageId: string, body: string) {
		this.writes++;
		const old = this.getMessage(messageId);
		const refs =
			old?.imageRefs && retainedImageRefs(old.imageRefs, old.body, body);
		this.setCols(
			"messages",
			"body=?,image_refs=?",
			"id=?",
			body,
			refs?.length ? JSON.stringify(refs) : null,
			messageId,
		);
		if (old?.body.includes("Attached: ")) {
			const kept = new Set(splitAttached(body).files.map((f) => f.path));
			for (const f of splitAttached(old.body).files) {
				const id = attachedUploadId(f.path);
				if (id && !kept.has(f.path))
					this.del(
						"outgoing_previews",
						"message_id=? AND upload=? AND published=0",
						messageId,
						id,
					);
			}
		}
	}
	reassign(fromAgentId: string, toAgentId: string) {
		this.writes++;
		if (fromAgentId === toAgentId) return;
		this.run(
			"UPDATE OR IGNORE receipts SET agent_id = ? WHERE agent_id = ?",
			toAgentId,
			fromAgentId,
		);
		this.del("receipts", "agent_id = ?", fromAgentId);
	}
	repliesTo(messageId: string) {
		return this.listBy(
			"messages",
			"WHERE reply_to = ? ORDER BY created_at ASC",
			toMessage,
			messageId,
		);
	}
	thread(threadId: string, limit = 200, agentId: string | null = null) {
		return this.mapAll(
			agentId
				? `SELECT m.* FROM messages m WHERE thread_id = ? AND (m.from_id = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.agent_id = ?)) ORDER BY m.created_at ASC LIMIT ?`
				: "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?",
			toMessage,
			threadId,
			...(agentId ? [agentId, agentId] : []),
			limit,
		);
	}
	search(agentId: string | null, query: string, limit = 50) {
		const like = `%${query.replace(/[%_]/g, "\\$&")}%`;
		return this.mapAll(
			agentId
				? `SELECT DISTINCT m.* FROM messages m LEFT JOIN receipts r ON r.message_id = m.id WHERE (m.from_id = ? OR r.agent_id = ?) AND m.body LIKE ? ESCAPE '\\' ORDER BY m.created_at DESC LIMIT ?`
				: "SELECT * FROM messages WHERE body LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?",
			toMessage,
			...(agentId ? [agentId, agentId] : []),
			like,
			limit,
		);
	}

	assignedName(agentId: string) {
		return this.one(
			"SELECT name,base FROM agent_names WHERE agent_id=?",
			agentId,
		) as { name: string; base: string | null } | undefined;
	}
	nameOwner(name: string) {
		return optStr(this.col("agent_names", "agent_id", "name=?", name));
	}
	assignName(agentId: string, base: string, name: string) {
		this.put("agent_names", { agentId, base, name }, "agentId base name", {
			conflict: "agent_id",
			update: "base name",
		});
	}
	releaseName(agentId: string) {
		this.del("agent_names", "agent_id=?", agentId);
	}
	releaseAbsentNames(liveIds: string[]) {
		this.del(
			"agent_names",
			"agent_id NOT IN (SELECT value FROM json_each(?))",
			JSON.stringify(liveIds),
		);
	}
	saveIdentity(agentId: string, id: SavedIdentity, now: number) {
		this.put(
			"identities",
			{ agentId, ...id, updatedAt: now },
			"agentId name tags:json activity=summary inbound updatedAt",
			{
				conflict: "agent_id",
				update: "name tags activity=summary inbound updatedAt",
			},
		);
	}
	loadIdentity(agentId: string): SavedIdentity | null {
		const row = this.one(
			"SELECT * FROM identities WHERE agent_id = ?",
			agentId,
		);
		if (!row) return null;
		let tags: string[] = [];
		try {
			const parsed: unknown = JSON.parse(str(row.tags));
			if (
				Array.isArray(parsed) &&
				parsed.every((t): t is string => typeof t === "string")
			)
				tags = parsed;
			else
				daemonLog(`saved tags for ${agentId} are not a string list; ignored`);
		} catch (e) {
			daemonLog(
				`saved tags for ${agentId} unreadable: ${(e as Error).message}`,
			);
		}
		return {
			name: optStr(row.name),
			tags,
			activity: optStr(row.summary),
			inbound: (optStr(row.inbound) as Agent["inbound"]) ?? null,
		};
	}

	prune(now: number, maxAgeMs: number) {
		this.writes++;
		const cutoff = now - maxAgeMs;
		this.del(
			"receipts",
			"message_id IN (SELECT id FROM messages WHERE created_at < ?)",
			cutoff,
		);
		this.del(
			"outgoing_previews",
			"published=0 AND message_id IN (SELECT id FROM messages WHERE created_at < ?)",
			cutoff,
		);
		this.del("messages", "created_at < ?", cutoff);
		this.del("uploaded_images", "expires <= ?", now);
	}

	originOf(messageId: string) {
		return optStr(this.col("messages", "origin_machine", "id = ?", messageId));
	}
	outboxAdd(
		peer: string,
		messageId: string,
		targetIds: string[],
		now: number,
		expiresAt: number,
		sender: string | null = null,
	) {
		const existing = this.col(
			"outbox",
			"target_ids",
			"peer_machine = ? AND message_id = ?",
			peer,
			messageId,
		);
		const ids = existing
			? [...new Set([...jsonArr(existing), ...targetIds])]
			: targetIds;
		this.put(
			"outbox",
			{
				peer,
				messageId,
				targetIds: ids,
				attempts: 0,
				nextAttemptAt: now,
				createdAt: now,
				expiresAt,
				sender,
			},
			"peer=peer_machine messageId targetIds:json attempts nextAttemptAt createdAt expiresAt sender",
			{
				conflict: "peer_machine, message_id",
				update: "targetIds nextAttemptAt",
				extraSet: "sender = COALESCE(excluded.sender, outbox.sender)",
			},
		);
	}
	outboxDue(peer: string, now: number, limit = 200) {
		return this.listBy(
			"outbox",
			"WHERE peer_machine = ? AND next_attempt_at <= ? ORDER BY created_at LIMIT ?",
			toOutbox,
			peer,
			now,
			limit,
		);
	}
	outboxDuePeers(now: number) {
		return this.mapAll(
			"SELECT DISTINCT peer_machine FROM outbox WHERE next_attempt_at <= ?",
			(r) => str(r.peer_machine),
			now,
		);
	}
	outboxFor(peer: string) {
		return this.listBy(
			"outbox",
			"WHERE peer_machine = ? ORDER BY created_at",
			toOutbox,
			peer,
		);
	}
	hasOutgoingReply(peer: string, messageId: string, fromId: string) {
		return Boolean(
			this.one(
				"SELECT 1 FROM messages m JOIN outbox o ON o.message_id = m.id WHERE m.reply_to = ? AND m.from_id = ? AND o.peer_machine = ? LIMIT 1",
				messageId,
				fromId,
				peer,
			),
		);
	}
	outboxMarkSending(peer: string, messageIds: string[], on: boolean) {
		for (const id of messageIds) {
			const key = `${peer}\0${id}`;
			if (on) this.outboxSending.add(key);
			else this.outboxSending.delete(key);
		}
	}
	outboxIsSending(peer: string, messageId: string) {
		return this.outboxSending.has(`${peer}\0${messageId}`);
	}
	outboxDone(peer: string, messageId: string) {
		this.del("outbox", "peer_machine = ? AND message_id = ?", peer, messageId);
	}
	outboxRetry(peer: string, messageId: string, next: number, error: string) {
		this.setCols(
			"outbox",
			"attempts = attempts + 1, next_attempt_at = ?, last_error = ?",
			"peer_machine = ? AND message_id = ?",
			next,
			error.slice(0, 500),
			peer,
			messageId,
		);
	}
	outboxDropTarget(peer: string, messageId: string, targetId: string): boolean {
		if (this.outboxIsSending(peer, messageId)) return false;
		const raw = this.col(
			"outbox",
			"target_ids",
			"peer_machine = ? AND message_id = ?",
			peer,
			messageId,
		);
		if (!raw) return false;
		const ids = jsonArr(raw);
		if (!ids.includes(targetId)) return false;
		const left = ids.filter((id) => id !== targetId);
		this.writes++;
		if (left.length === 0) this.outboxDone(peer, messageId);
		else
			this.setCols(
				"outbox",
				"target_ids=?",
				"peer_machine = ? AND message_id = ?",
				JSON.stringify(left),
				peer,
				messageId,
			);
		return true;
	}
	outboxWake(peer: string, now: number) {
		this.setCols("outbox", "next_attempt_at=?", "peer_machine = ?", now, peer);
	}
	outboxExpire(now: number) {
		const rows = this.listBy("outbox", "WHERE expires_at <= ?", toOutbox, now);
		if (rows.length) this.del("outbox", "expires_at <= ?", now);
		return rows;
	}
	trackSet(t: TrackedCopy) {
		this.put(
			"fed_tracking",
			{ ...t },
			"messageId machineId targets:json sig until",
			{ conflict: "message_id", update: "machineId targets sig until" },
		);
	}
	trackSig(messageId: string, sig: string) {
		this.setCols("fed_tracking", "sig=?", "message_id = ?", sig, messageId);
	}
	tracked(now: number) {
		this.del("fed_tracking", "until < ?", now);
		return this.listBy("fed_tracking", "", (r) =>
			readRow<TrackedCopy>(READ.tracked, r),
		);
	}
	savePeer(p: PeerRecord, now: number) {
		this.put(
			"peers",
			{ ...p, createdAt: now },
			"machineId name node dnsName allowed:bool pulsarVersion fedProtocol:json lastSeen createdAt port",
			{
				conflict: "machine_id",
				update: "name node dnsName allowed pulsarVersion fedProtocol lastSeen",
				extraSet: "port = COALESCE(peers.port, excluded.port)",
			},
		);
	}
	peers() {
		return this.listBy("peers", "ORDER BY name", (r) =>
			readRow<PeerRecord>(READ.peer, r),
		);
	}

	private loadLineage(): Map<string, AgentLineage> {
		if (!this.lineageCache) {
			const map = new Map<string, AgentLineage>();
			for (const r of this.all(
				"SELECT agent_id, parent_id, kind FROM agent_lineage",
			))
				map.set(str(r.agent_id), {
					parentId: str(r.parent_id),
					kind: str(r.kind) as AgentLineage["kind"],
				});
			this.lineageCache = map;
		}
		return this.lineageCache;
	}
	private loadArchives(): Set<string> {
		if (!this.archivesCache)
			this.archivesCache = new Set(
				this.all("SELECT agent_id FROM agent_archives").map((r) =>
					str(r.agent_id),
				),
			);
		return this.archivesCache;
	}
	setLineage(
		agentId: string,
		parentId: string,
		kind: "spawn" | "fork" | "handoff",
		now = Date.now(),
	) {
		this.put(
			"agent_lineage",
			{ agentId, parentId, kind, createdAt: now },
			"agentId parentId kind createdAt",
			{ conflict: "agent_id", update: "parentId kind createdAt" },
		);
		this.lineageCache?.set(agentId, { parentId, kind });
		this.viewVersionCounter++;
	}
	getLineage(agentId: string) {
		return this.loadLineage().get(agentId) ?? null;
	}
	lineageChildren(parentId: string) {
		return this.mapAll(
			"SELECT agent_id FROM agent_lineage WHERE parent_id = ? ORDER BY created_at DESC",
			(r) => str(r.agent_id),
			parentId,
		);
	}
	isDescendantAgent(ancestorId: string, targetId: string): boolean {
		if (!ancestorId || !targetId || ancestorId === targetId) return false;
		const seen = new Set<string>([targetId]);
		let current: string | null = targetId;
		for (let i = 0; i < 64 && current; i++) {
			const parent: string | null = this.getLineage(current)?.parentId ?? null;
			if (!parent || seen.has(parent)) return false;
			if (parent === ancestorId) return true;
			seen.add(parent);
			current = parent;
		}
		return false;
	}
	archiveAgent(
		agentId: string,
		archivedBy: string | null = null,
		now = Date.now(),
	) {
		this.put(
			"agent_archives",
			{ agentId, archivedAt: now, archivedBy },
			"agentId archivedAt archivedBy",
			{ conflict: "agent_id", update: "archivedAt archivedBy" },
		);
		this.archivesCache?.add(agentId);
		this.viewVersionCounter++;
	}
	unarchiveAgent(agentId: string): boolean {
		const changed = this.del("agent_archives", "agent_id = ?", agentId);
		if (changed) {
			this.archivesCache?.delete(agentId);
			this.viewVersionCounter++;
		}
		return changed;
	}
	isArchived(agentId: string) {
		return this.loadArchives().has(agentId);
	}
	archivedAgentIds() {
		return new Set(this.loadArchives());
	}

	listProfiles() {
		return this.listBy(
			"agent_profiles",
			"ORDER BY LOWER(name), updated_at DESC",
			toProfile,
		);
	}
	getProfile(idOrName: string): AgentProfile | null {
		const key = idOrName.trim();
		return key
			? this.getBy(
					"agent_profiles",
					"id = ? OR LOWER(name) = LOWER(?)",
					toProfile,
					key,
					key,
				)
			: null;
	}
	upsertProfile(
		input: Omit<AgentProfile, "id" | "updatedAt"> & { id?: string },
		now = Date.now(),
	): AgentProfile {
		const name = input.name.trim();
		if (!name) throw new Error("Profile name is required.");
		const existingByName = this.col(
			"agent_profiles",
			"id",
			"LOWER(name) = LOWER(?)",
			name,
		);
		const id =
			input.id?.trim() ||
			(existingByName
				? str(existingByName)
				: `prof_${randomUUID().replaceAll("-", "").slice(0, 12)}`);
		if (existingByName && str(existingByName) !== id)
			throw new Error(`A profile named "${name}" already exists.`);
		const tags = Array.isArray(input.tags)
			? input.tags.map((t) => t.trim()).filter(Boolean)
			: [];
		this.put(
			"agent_profiles",
			{ ...input, id, name, tags, updatedAt: now },
			"id name harness model effort mode worktree:bool copyEnv:bool tags:json promptPrefix setupCmd updatedAt",
			{ conflict: "id" },
		);
		return this.getProfile(id)!;
	}
	deleteProfile(idOrName: string) {
		const key = idOrName.trim();
		return key
			? this.del("agent_profiles", "id = ? OR LOWER(name) = LOWER(?)", key, key)
			: false;
	}
	getProjectPrefs(root: string) {
		return this.getBy(
			"project_prefs",
			"root = ?",
			(r) => readRow<ProjectPrefs>(READ.prefs, r),
			root,
		);
	}
	setProjectPrefs(
		prefs: Omit<ProjectPrefs, "updatedAt">,
		now = Date.now(),
	): ProjectPrefs {
		this.put(
			"project_prefs",
			{ ...prefs, updatedAt: now },
			"root defaultProfileId copyEnv:bool setupCmd updatedAt",
			{ conflict: "root" },
		);
		return this.getProjectPrefs(prefs.root)!;
	}
	getAgentControlPolicy(): AgentControlPolicy {
		return oneOf(
			this.metaGet("agent_control_policy"),
			["auto-owned", "deny"],
			"confirm",
		);
	}
	setAgentControlPolicy(policy: AgentControlPolicy) {
		this.metaSet("agent_control_policy", policy);
	}

	saveCheckpoint(cp: StoredCheckpoint) {
		this.put(
			"turn_checkpoints",
			{ ...cp },
			"id agentId agentName cwd repoRoot turnId eventId label ref commitSha treeSha headSha filesChanged createdAt",
			{ or: "REPLACE" },
		);
	}
	listCheckpoints(agentId: string, limit = 30) {
		return this.listBy(
			"turn_checkpoints",
			"WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?",
			toCheckpoint,
			agentId,
			limit,
		);
	}
	getCheckpoint(idOrRef: string, agentId?: string) {
		return this.getBy(
			"turn_checkpoints",
			`(id = ? OR ref = ?)${agentId ? " AND agent_id = ?" : ""}`,
			toCheckpoint,
			idOrRef,
			idOrRef,
			...(agentId ? [agentId] : []),
		);
	}
	pruneCheckpoints(agentId: string, keep = 30) {
		const rows = this.all(
			"SELECT * FROM turn_checkpoints WHERE agent_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?",
			agentId,
			keep,
		);
		for (const r of rows) this.del("turn_checkpoints", "id = ?", str(r.id));
		return rows.map(toCheckpoint);
	}
	recordCommitAttribution(attr: Omit<AttributionRow, "shortSha">) {
		this.put(
			"commit_attributions",
			attr,
			"sha repoRoot agentId agentName harness machine branch turnId eventId summary recordedAt",
			{
				conflict: "sha",
				update: "",
				extraSet:
					"branch=COALESCE(excluded.branch,commit_attributions.branch),turn_id=COALESCE(excluded.turn_id,commit_attributions.turn_id),event_id=COALESCE(excluded.event_id,commit_attributions.event_id),summary=COALESCE(excluded.summary,commit_attributions.summary)",
			},
		);
	}
	getCommitAttribution(shaOrPrefix: string, repoRoot?: string) {
		const cleanSha = shaOrPrefix.trim().toLowerCase();
		if (!/^[0-9a-f]{4,64}$/.test(cleanSha)) return null;
		const cleanRoot = repoRoot?.trim() || undefined;
		return this.getBy(
			"commit_attributions",
			`${cleanRoot ? "repo_root = ? AND " : ""}(sha = ? OR sha LIKE ?) ORDER BY recorded_at DESC`,
			toAttribution,
			...(cleanRoot ? [cleanRoot] : []),
			cleanSha,
			`${cleanSha}%`,
		);
	}
	listAgentCommits(agentId: string, limit = 20) {
		return this.listBy(
			"commit_attributions",
			"WHERE agent_id = ? ORDER BY recorded_at DESC LIMIT ?",
			toAttribution,
			agentId,
			limit,
		);
	}
	setAgentSummary(agentId: string, summary: string, turnId?: string) {
		const cleanSummary = summary.trim();
		if (!cleanSummary) return;
		this.loadSummariesCache().set(agentId, cleanSummary);
		this.viewVersionCounter++;
		this.put(
			"agent_summaries",
			{ agentId, summary: cleanSummary, turnId, updatedAt: Date.now() },
			"agentId summary turnId updatedAt",
			{
				conflict: "agent_id",
				update: "summary updatedAt",
				extraSet: "turn_id=COALESCE(excluded.turn_id,agent_summaries.turn_id)",
			},
		);
	}
	getAgentSummary(agentId: string) {
		return this.loadSummariesCache().get(agentId);
	}
	private loadSummariesCache(): Map<string, string> {
		if (!this.summariesCache) {
			const map = new Map<string, string>();
			for (const r of this.all("SELECT agent_id, summary FROM agent_summaries"))
				map.set(str(r.agent_id), str(r.summary));
			this.summariesCache = map;
		}
		return this.summariesCache;
	}

	// ------------------------------------------------------------ bus rooms

	private touchRoom(slug: string, now = Date.now()) {
		this.setCols("rooms", "updated_at=?", "slug = ?", now, slug);
	}
	upsertRoom(
		input: Pick<StoredRoom, "slug" | "title" | "createdBy" | "createdByName"> &
			Partial<Pick<StoredRoom, "goal" | "kind">> & { now?: number },
	): { room: StoredRoom; created: boolean } {
		const now = input.now ?? Date.now();
		const created = !this.getRoom(input.slug);
		this.put(
			"rooms",
			{
				...input,
				kind: input.kind ?? "room",
				archived: 0,
				createdAt: now,
				updatedAt: now,
			},
			"slug title goal kind createdBy createdByName archived createdAt updatedAt",
			{
				conflict: "slug",
				update: "updatedAt",
				extraSet:
					"title=CASE WHEN length(excluded.title)>0 THEN excluded.title ELSE rooms.title END,goal=COALESCE(excluded.goal,rooms.goal),kind=COALESCE(excluded.kind,rooms.kind),archived=0",
			},
		);
		return { room: this.getRoom(input.slug)!, created };
	}
	updateRoom(
		slug: string,
		patch: Partial<Pick<StoredRoom, "title" | "goal" | "kind" | "archived">>,
	): StoredRoom | null {
		const cur = this.getRoom(slug);
		if (!cur) return null;
		this.patchFrom(
			"rooms",
			{ ...cur },
			{ ...patch, updatedAt: Date.now() },
			"title goal kind archived:bool updatedAt",
			"slug = ?",
			slug,
		);
		return this.getRoom(slug);
	}
	archiveRoom(slug: string, archived = true) {
		return this.updateRoom(slug, { archived });
	}
	getRoom(slug: string) {
		return this.getBy("rooms", "slug = ?", toRoom, slug);
	}
	listRooms(includeArchived = false) {
		return this.listBy(
			"rooms",
			includeArchived
				? "ORDER BY archived ASC, updated_at DESC"
				: "WHERE archived = 0 ORDER BY updated_at DESC",
			toRoom,
		);
	}
	upsertRoomMember(
		input: Pick<RoomMemberInfo, "roomSlug" | "memberId" | "memberName"> &
			Partial<Pick<RoomMemberInfo, "role" | "joinedAt">>,
	) {
		this.put(
			"room_members",
			{
				...input,
				role: input.role ?? "member",
				joinedAt: input.joinedAt ?? Date.now(),
				lastReadSeq: 0,
			},
			"roomSlug memberId memberName role joinedAt lastReadSeq",
			{
				conflict: "room_slug, member_id",
				update: "memberName",
				extraSet: "role=COALESCE(excluded.role,room_members.role)",
			},
		);
	}
	removeRoomMember(roomSlug: string, memberId: string) {
		return this.del(
			"room_members",
			"room_slug = ? AND member_id = ?",
			roomSlug,
			memberId,
		);
	}
	getRoomMember(roomSlug: string, memberId: string) {
		return this.getBy(
			"room_members",
			"room_slug = ? AND member_id = ?",
			toRoomMember,
			roomSlug,
			memberId,
		);
	}
	listRoomMembers(roomSlug: string) {
		return this.listBy(
			"room_members",
			"WHERE room_slug = ? ORDER BY joined_at ASC",
			toRoomMember,
			roomSlug,
		);
	}
	updateRoomMemberReadSeq(roomSlug: string, memberId: string, seq: number) {
		this.setCols(
			"room_members",
			"last_read_seq = MAX(last_read_seq, ?)",
			"room_slug = ? AND member_id = ?",
			seq,
			roomSlug,
			memberId,
		);
	}

	appendRoomMessage(input: {
		id: string;
		roomSlug: string;
		fromId: string;
		fromName: string;
		fromHarness?: string | null;
		fromKind?: "agent" | "operator" | "system";
		body: string;
		mentions?: string[];
		replyTo?: string | null;
		pinned?: boolean;
		createdAt?: number;
	}): RoomMessageInfo {
		const now = input.createdAt ?? Date.now();
		return this.transaction(() => {
			const seq =
				num(
					this.one(
						"SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE room_slug = ?",
						input.roomSlug,
					)?.max_seq ?? 0,
				) + 1;
			const mentions = input.mentions ?? [];
			const fromKind = input.fromKind ?? "agent";
			const pinned = Boolean(input.pinned);
			this.put(
				"room_messages",
				{ ...input, seq, fromKind, mentions, pinned, createdAt: now },
				"id roomSlug seq fromId fromName fromHarness fromKind body mentions=mentions_json:json replyTo pinned:bool createdAt",
			);
			this.touchRoom(input.roomSlug, now);
			return {
				id: input.id,
				roomSlug: input.roomSlug,
				seq,
				fromId: input.fromId,
				fromName: input.fromName,
				...(input.fromHarness ? { fromHarness: input.fromHarness } : {}),
				fromKind,
				body: input.body,
				mentions,
				replyTo: input.replyTo ?? null,
				pinned,
				createdAt: now,
			};
		});
	}

	listRoomMessages(
		roomSlug: string,
		opts?: {
			sinceSeq?: number;
			beforeSeq?: number;
			limit?: number;
			pinnedOnly?: boolean;
		},
	): RoomMessageInfo[] {
		const where = ["room_slug = ?"];
		const params: SqlParam[] = [roomSlug];
		if (opts?.sinceSeq !== undefined) {
			where.push("seq > ?");
			params.push(opts.sinceSeq);
		}
		if (opts?.beforeSeq !== undefined) {
			where.push("seq < ?");
			params.push(opts.beforeSeq);
		}
		if (opts?.pinnedOnly) where.push("pinned = 1");
		return this.listBy(
			"room_messages",
			`WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
			toRoomMessage,
			...params,
			opts?.limit ?? 100,
		).reverse();
	}
	getRoomMessage(id: string) {
		return this.getBy("room_messages", "id = ?", toRoomMessage, id);
	}
	setRoomMessagePinned(id: string, pinned: boolean): RoomMessageInfo | null {
		if (
			!this.setCols("room_messages", "pinned=?", "id = ?", pinned ? 1 : 0, id)
		)
			return null;
		const msg = this.getRoomMessage(id);
		if (msg) this.touchRoom(msg.roomSlug);
		return msg;
	}
	roomCounts(roomSlug: string) {
		const mRow = this.one(
			"SELECT COUNT(*) AS n FROM room_members WHERE room_slug = ?",
			roomSlug,
		);
		const cRow = this.one(
			"SELECT COUNT(*) AS n, COALESCE(SUM(pinned), 0) AS p FROM room_messages WHERE room_slug = ?",
			roomSlug,
		);
		return {
			memberCount: num(mRow?.n ?? 0),
			messageCount: num(cRow?.n ?? 0),
			pinnedCount: num(cRow?.p ?? 0),
			latestMessage: this.listRoomMessages(roomSlug, { limit: 1 })[0] ?? null,
		};
	}

	// Bus Task Lanes

	private touchLane(slug: string, now: number) {
		this.setCols("lanes", "updated_at=?", "slug = ?", now, slug);
	}
	createLane(
		input: Pick<
			LaneSummary,
			"slug" | "title" | "goal" | "roomSlug" | "createdBy"
		> & { now: number },
	): LaneSummary {
		this.put(
			"lanes",
			{ ...input, createdAt: input.now, updatedAt: input.now },
			"slug title goal roomSlug createdBy createdAt updatedAt",
		);
		return this.getLane(input.slug)!;
	}
	getLane(slug: string) {
		const r = this.one("SELECT * FROM lanes WHERE slug = ? LIMIT 1", slug);
		return r
			? readRow<LaneSummary>(READ.lane, r, { counts: this.laneCounts(slug) })
			: null;
	}
	listLanes(opts: { includeArchived?: boolean } = {}) {
		return this.listBy(
			"lanes",
			opts.includeArchived
				? "ORDER BY updated_at DESC"
				: "WHERE archived_at IS NULL ORDER BY updated_at DESC",
			(r) =>
				readRow<LaneSummary>(READ.lane, r, {
					counts: this.laneCounts(str(r.slug)),
				}),
		);
	}
	private laneCounts(slug: string): LaneSummary["counts"] {
		const counts: LaneSummary["counts"] = {
			total: 0,
			pending: 0,
			claimed: 0,
			done: 0,
			failed: 0,
			cancelled: 0,
		};
		for (const r of this.all(
			"SELECT status, COUNT(*) AS n FROM lane_tasks WHERE lane_slug = ? GROUP BY status",
			slug,
		)) {
			const n = num(r.n ?? 0);
			const st = str(r.status) as LaneTaskStatus;
			if (st in counts) counts[st] = n;
			if (st !== "cancelled") counts.total += n;
		}
		return counts;
	}
	addLaneTask(
		input: Pick<
			LaneTaskInfo,
			| "id"
			| "laneSlug"
			| "title"
			| "description"
			| "priority"
			| "deps"
			| "files"
			| "maxAttempts"
		> & { now: number },
	): LaneTaskInfo {
		this.put(
			"lane_tasks",
			{ ...input, createdAt: input.now, updatedAt: input.now },
			"id laneSlug title description priority deps:json files:json maxAttempts createdAt updatedAt",
		);
		this.touchLane(input.laneSlug, input.now);
		return this.getLaneTask(input.id)!;
	}
	getLaneTask(id: string) {
		return this.getBy("lane_tasks", "id = ?", toLaneTask, id);
	}
	listLaneTasks(laneSlug: string) {
		return this.listBy(
			"lane_tasks",
			"WHERE lane_slug = ? ORDER BY priority DESC, created_at ASC, id ASC",
			toLaneTask,
			laneSlug,
		);
	}
	listClaimedLaneTasks(laneSlug?: string) {
		return this.listBy(
			"lane_tasks",
			`WHERE ${laneSlug ? "lane_slug = ? AND " : ""}status = 'claimed'`,
			toLaneTask,
			...(laneSlug ? [laneSlug] : []),
		);
	}

	reclaimTasksForOwner(
		ownerId: string,
		now: number,
		reason = "owner disconnected",
	) {
		if (this.closed) return [];
		return this.transaction(() =>
			this.all(
				"SELECT id, lane_slug, title, owner_name, attempts, max_attempts FROM lane_tasks WHERE status = 'claimed' AND owner_id = ?",
				ownerId,
			).map((r) => {
				const id = str(r.id);
				const laneSlug = str(r.lane_slug);
				const ownerName = optStr(r.owner_name);
				const status: LaneTaskStatus =
					num(r.attempts) < num(r.max_attempts) ? "pending" : "failed";
				this.setCols(
					"lane_tasks",
					"status=?,owner_id=NULL,owner_name=NULL,lease_until=NULL,error=?,updated_at=?",
					"id = ? AND status = 'claimed'",
					status,
					`reclaimed: ${ownerName ?? ownerId} ${reason}`,
					now,
					id,
				);
				this.touchLane(laneSlug, now);
				return { id, laneSlug, title: str(r.title), ownerName, status };
			}),
		);
	}
	reclaimExpiredLaneTasks(
		now: number,
		laneSlug?: string,
	): { requeued: string[]; failed: string[] } {
		const requeued: string[] = [];
		const failed: string[] = [];
		this.transaction(() => {
			for (const r of this.all(
				`SELECT id, lane_slug, attempts, max_attempts FROM lane_tasks WHERE ${laneSlug ? "lane_slug = ? AND " : ""}status = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?`,
				...(laneSlug ? [laneSlug] : []),
				now,
			)) {
				const id = str(r.id);
				const requeue = num(r.attempts) < num(r.max_attempts);
				this.setCols(
					"lane_tasks",
					`status=?,owner_id=NULL,owner_name=NULL,lease_until=NULL,error=${requeue ? "error" : "COALESCE(error, 'lease expired after max attempts')"},updated_at=?`,
					"id = ? AND status = 'claimed'",
					requeue ? "pending" : "failed",
					now,
					id,
				);
				(requeue ? requeued : failed).push(id);
				this.touchLane(str(r.lane_slug), now);
			}
		});
		return { requeued, failed };
	}
	claimNextLaneTask(input: {
		laneSlug: string;
		ownerId: string;
		ownerName: string;
		leaseMs: number;
		now: number;
	}): LaneTaskInfo | null {
		this.reclaimExpiredLaneTasks(input.now, input.laneSlug);
		return this.transaction(() => {
			const doneIds = new Set(
				this.all(
					"SELECT id FROM lane_tasks WHERE lane_slug = ? AND status = 'done'",
					input.laneSlug,
				).map((r) => str(r.id)),
			);
			const ready = this.all(
				"SELECT * FROM lane_tasks WHERE lane_slug = ? AND status = 'pending' ORDER BY priority DESC, created_at ASC, id ASC",
				input.laneSlug,
			).find((r) => jsonArr(r.deps).every((d) => doneIds.has(d)));
			if (!ready) return null;
			const id = str(ready.id);
			const claimed = this.setCols(
				"lane_tasks",
				"status='claimed',owner_id=?,owner_name=?,lease_until=?,attempts=attempts+1,updated_at=?",
				"id = ? AND status = 'pending'",
				input.ownerId,
				input.ownerName,
				input.now + input.leaseMs,
				input.now,
				id,
			);
			this.touchLane(input.laneSlug, input.now);
			return claimed ? this.getLaneTask(id) : null;
		});
	}
	heartbeatLaneTask(id: string, leaseUntil: number, now: number) {
		return this.setCols(
			"lane_tasks",
			"lease_until=?,updated_at=?",
			"id = ? AND status = 'claimed'",
			leaseUntil,
			now,
			id,
		)
			? this.getLaneTask(id)
			: null;
	}
	private updateLaneTask(
		id: string,
		now: number,
		apply: (t: LaneTaskInfo) => boolean,
	): LaneTaskInfo | null {
		const t = this.getLaneTask(id);
		if (!t || !apply(t)) return null;
		this.touchLane(t.laneSlug, now);
		return this.getLaneTask(id);
	}
	completeLaneTask(id: string, result: string | null, now: number) {
		return this.updateLaneTask(id, now, () =>
			this.setCols(
				"lane_tasks",
				"status='done',lease_until=NULL,result=?,error=NULL,updated_at=?",
				"id = ? AND status IN ('claimed', 'pending')",
				result,
				now,
				id,
			),
		);
	}
	failLaneTask(id: string, error: string | null, now: number) {
		return this.updateLaneTask(id, now, (t) => {
			const next: LaneTaskStatus =
				t.attempts < t.maxAttempts ? "pending" : "failed";
			return this.setCols(
				"lane_tasks",
				"status=?,owner_id=?,owner_name=?,lease_until=NULL,error=?,updated_at=?",
				"id = ? AND status IN ('claimed', 'pending')",
				next,
				next === "pending" ? null : t.ownerId,
				next === "pending" ? null : t.ownerName,
				error,
				now,
				id,
			);
		});
	}
	requeueLaneTask(id: string, now: number) {
		return this.updateLaneTask(id, now, () => {
			this.setCols(
				"lane_tasks",
				"status='pending',owner_id=NULL,owner_name=NULL,lease_until=NULL,attempts=0,error=NULL,updated_at=?",
				"id = ?",
				now,
				id,
			);
			return true;
		});
	}
	cancelLaneTask(id: string, now: number) {
		return this.updateLaneTask(id, now, () =>
			this.setCols(
				"lane_tasks",
				"status='cancelled',lease_until=NULL,updated_at=?",
				"id = ? AND status != 'done'",
				now,
				id,
			),
		);
	}

	// Schedules & Heartbeats

	createSchedule(
		input: Omit<
			ScheduleInfo,
			| "status"
			| "lastRunAt"
			| "lastStatus"
			| "lastError"
			| "createdAt"
			| "updatedAt"
		> & { now: number },
	): ScheduleInfo {
		this.put(
			"schedules",
			{ ...input, createdAt: input.now, updatedAt: input.now },
			"id name kind expr intervalSec target prompt skipIfBusy:bool nextRunAt createdBy createdAt updatedAt",
		);
		return this.getSchedule(input.id)!;
	}
	getSchedule(id: string) {
		return this.getBy("schedules", "id = ?", toSchedule, id);
	}
	listSchedules() {
		return this.listBy(
			"schedules",
			"ORDER BY created_at DESC, id ASC",
			toSchedule,
		);
	}
	listDueSchedules(now: number) {
		return this.listBy(
			"schedules",
			"WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
			toSchedule,
			now,
		);
	}
	updateSchedule(
		id: string,
		patch: Partial<
			Omit<
				ScheduleInfo,
				"id" | "kind" | "createdBy" | "createdAt" | "updatedAt"
			>
		>,
		now: number,
	): ScheduleInfo | null {
		const cur = this.getSchedule(id);
		if (!cur) return null;
		this.patchFrom(
			"schedules",
			{ ...cur },
			{ ...patch, updatedAt: now },
			"name expr intervalSec target prompt skipIfBusy:bool status nextRunAt lastRunAt lastStatus lastError updatedAt",
			"id = ?",
			id,
		);
		return this.getSchedule(id);
	}
	deleteSchedule(id: string) {
		return this.del("schedules", "id = ?", id);
	}
	recordScheduleRun(input: ScheduleRunInfo): ScheduleRunInfo {
		this.put(
			"schedule_runs",
			{ ...input },
			"id scheduleId startedAt finishedAt status detail",
		);
		return { ...input };
	}
	listScheduleRuns(scheduleId: string, limit = 25) {
		return this.listBy(
			"schedule_runs",
			"WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?",
			(r) => readRow<ScheduleRunInfo>(READ.schedRun, r),
			scheduleId,
			limit,
		);
	}

	// Durable Workflows

	recordWorkflowRun(input: WorkflowRunInfo): WorkflowRunInfo {
		this.put(
			"workflow_runs",
			{ ...input },
			"id name args:json status exitCode stdout stderr startedAt finishedAt triggeredBy",
		);
		return { ...input };
	}
	updateWorkflowRun(
		id: string,
		patch: Partial<
			Pick<
				WorkflowRunInfo,
				"status" | "exitCode" | "stdout" | "stderr" | "finishedAt"
			>
		>,
	): WorkflowRunInfo | null {
		const cur = this.getBy("workflow_runs", "id = ?", toWorkflowRun, id);
		if (!cur) return null;
		this.patchFrom(
			"workflow_runs",
			{ ...cur },
			patch,
			"status exitCode stdout stderr finishedAt",
			"id = ?",
			id,
		);
		return this.getBy("workflow_runs", "id = ?", toWorkflowRun, id);
	}
	listWorkflowRuns(name?: string, limit = 25) {
		return this.listBy(
			"workflow_runs",
			`${name ? "WHERE name = ? " : ""}ORDER BY started_at DESC LIMIT ?`,
			toWorkflowRun,
			...(name ? [name] : []),
			limit,
		);
	}

	// Universal HITL & Command Guardrails

	createHitlRequest(
		input: Omit<HitlRequestInfo, "status" | "answer" | "answeredAt">,
	): HitlRequestInfo {
		this.writes++;
		this.put(
			"hitl_requests",
			{ ...input },
			"id messageId agentId agentName kind title body payload=payload_json:json createdAt",
		);
		return this.getHitlRequest(input.id)!;
	}
	getHitlRequest(id: string) {
		return this.getBy("hitl_requests", "id = ?", toHitlRequest, id);
	}
	getHitlByMessage(messageId: string) {
		return this.getBy(
			"hitl_requests",
			"message_id = ?",
			toHitlRequest,
			messageId,
		);
	}
	listHitlRequests(
		opts: { status?: HitlStatus; agentId?: string; limit?: number } = {},
	) {
		const clauses: string[] = [];
		const params: SqlParam[] = [];
		if (opts.status) {
			clauses.push("status = ?");
			params.push(opts.status);
		}
		if (opts.agentId) {
			clauses.push("agent_id = ?");
			params.push(opts.agentId);
		}
		return this.listBy(
			"hitl_requests",
			`${clauses.length ? `WHERE ${clauses.join(" AND ")} ` : ""}ORDER BY created_at DESC LIMIT ?`,
			toHitlRequest,
			...params,
			Math.min(Math.max(opts.limit ?? 100, 1), 500),
		);
	}
	latestPendingHitlForAgent(agentId: string) {
		return this.getBy(
			"hitl_requests",
			"agent_id = ? AND status = 'pending' ORDER BY created_at DESC",
			toHitlRequest,
			agentId,
		);
	}
	resolveHitlRequest(
		id: string,
		status: Exclude<HitlStatus, "pending">,
		answer: HitlAnswer | null,
		answeredAt: number,
	): HitlRequestInfo | null {
		if (
			!this.setCols(
				"hitl_requests",
				"status=?,answer_json=?,answered_at=?",
				"id = ? AND status = 'pending'",
				status,
				answer ? JSON.stringify(answer) : null,
				answeredAt,
				id,
			)
		)
			return null;
		this.writes++;
		return this.getHitlRequest(id);
	}
	listCommandRules() {
		return this.listBy(
			"command_rules",
			"ORDER BY created_at ASC, id ASC",
			toCommandRule,
		);
	}
	upsertCommandRule(rule: CommandRule): CommandRule {
		this.writes++;
		this.put(
			"command_rules",
			{ ...rule },
			"id pattern match=match_type action reason enabled:bool createdAt updatedAt",
			{
				conflict: "id",
				update: "pattern match=match_type action reason enabled updatedAt",
			},
		);
		return rule;
	}
	replaceCommandRules(rules: CommandRule[]): CommandRule[] {
		this.writes++;
		this.transaction(() => {
			this.run("DELETE FROM command_rules");
			for (const r of rules) this.upsertCommandRule(r);
		});
		return this.listCommandRules();
	}
	deleteCommandRule(id: string) {
		this.writes++;
		return this.del("command_rules", "id = ?", id);
	}
}

type AuditRow = {
	at: number;
	principal: string;
	op: string;
	target: string | null;
	detail: string | null;
	ok: boolean;
};
type AttributionRow = {
	sha: string;
	shortSha: string;
	repoRoot: string;
	agentId: string;
	agentName: string;
	harness: string;
	machine: string;
	branch?: string;
	turnId?: string;
	eventId?: string;
	summary?: string;
	recordedAt: number;
};

export interface StoredRoom {
	slug: string;
	title: string;
	goal: string | null;
	kind: RoomKind;
	createdBy: string;
	createdByName: string;
	archived: boolean;
	createdAt: number;
	updatedAt: number;
}
export interface StoredCheckpoint {
	id: string;
	agentId: string;
	agentName: string;
	cwd: string;
	repoRoot: string;
	turnId?: string;
	eventId?: string;
	label?: string;
	ref: string;
	commitSha: string;
	treeSha: string;
	headSha?: string;
	filesChanged: number;
	createdAt: number;
}
export interface OutboxEntry {
	peer: string;
	messageId: string;
	targetIds: string[];
	attempts: number;
	nextAttemptAt: number;
	lastError: string | null;
	createdAt: number;
	expiresAt: number;
	sender: string | null;
}
export interface PeerRecord {
	machineId: string;
	name: string;
	node: string | null;
	dnsName: string | null;
	allowed: boolean;
	pulsarVersion: string | null;
	fedProtocol: [number, number] | null;
	lastSeen: number;
	port?: number | null;
}
export interface TrackedCopy {
	messageId: string;
	machineId: string;
	targets: string[];
	sig: string;
	until: number;
}
export interface PoolMemberRow {
	nodeId: string;
	name: string;
	login: string | null;
	verdict: "allow" | "deny";
	at: number;
}
