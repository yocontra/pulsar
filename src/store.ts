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
	ScheduleRunStatus,
	WorkflowRunInfo,
} from "./http/wire.ts";
import { daemonLog } from "./log.ts";
import type { OutgoingPreview } from "./service/outgoing-previews.ts";
import { defined, safeJsonParse } from "./service/util.ts";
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

/** Connection settings; run on every open, outside any transaction. */
const PRAGMAS = `PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA busy_timeout = 2000;
PRAGMA foreign_keys = ON;`;

/**
 * Schema version 1: the 1.x tables. A database with these tables and
 * `user_version` 0 (every 1.x install) is version 1.
 */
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

/**
 * A step that must hold whatever order branches merged in: `ensure` checks
 * for its own objects and adds what is missing. It runs when the step is
 * reached and again on every open, so a database that reached a later
 * version before this step existed still gets its tables and columns.
 */
export interface EnsureStep {
	ensure: (db: DatabaseSyncType) => void;
}

export type MigrationStep = string | EnsureStep;

function hasColumn(db: DatabaseSyncType, table: string, column: string) {
	return (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some(
		(c) => c.name === column,
	);
}

const ensureSql = (sql: string): EnsureStep => ({
	ensure: (db) => db.exec(sql),
});

function ensureCol(
	db: DatabaseSyncType,
	table: string,
	column: string,
	type = "TEXT DEFAULT NULL",
) {
	if (!hasColumn(db, table, column))
		db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

function ensureCols(
	table: string,
	cols: readonly (string | readonly [string, string])[],
	afterSql?: string,
): EnsureStep {
	return {
		ensure: (db) => {
			for (const c of cols) {
				if (typeof c === "string") ensureCol(db, table, c);
				else ensureCol(db, table, c[0], c[1]);
			}
			if (afterSql) db.exec(afterSql);
		},
	};
}

/**
 * Migrations by `PRAGMA user_version`: entry i takes the schema from version
 * i + 1 to i + 2. Additive only (new tables, new columns with defaults), so
 * an older pulsar can still open a newer database.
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
	{
		ensure: (db) => {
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
		},
	},
	// 4: approval context + Web Push subscriptions.
	{
		ensure: (db) => {
			for (const col of [
				"harness",
				"session_id",
				"prompt_id",
				"cwd",
				"branch",
				"session_grant",
				"answered_by",
				"decided_device",
				"decided_method",
			])
				ensureCol(db, "approvals", col);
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
		},
	},
	// 5: hot reads for full inboxes and replies.
	ensureSql(
		`CREATE INDEX IF NOT EXISTS receipts_queued ON receipts(agent_id) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to);`,
	),
	// 6: durable delivery bookkeeping.
	{
		ensure: (db) => {
			ensureCol(db, "messages", "tracked", "INTEGER NOT NULL DEFAULT 0");
			for (const [col, type] of [
				["attempt", "INTEGER NOT NULL DEFAULT 1"],
				["due_at", "INTEGER DEFAULT NULL"],
				["delivered_gen", "TEXT DEFAULT NULL"],
				["acked_at", "INTEGER DEFAULT NULL"],
				["result", "TEXT DEFAULT NULL"],
				["resume_key", "TEXT DEFAULT NULL"],
			] as const)
				ensureCol(db, "receipts", col, type);
			db.exec(
				`CREATE INDEX IF NOT EXISTS receipts_due ON receipts(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS receipts_resume ON receipts(resume_key) WHERE resume_key IS NOT NULL;`,
			);
		},
	},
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
	{
		ensure: (db) => {
			ensureCol(db, "push_subscriptions", "turns");
			ensureCol(
				db,
				"push_subscriptions",
				"in_app",
				"INTEGER NOT NULL DEFAULT 1",
			);
			ensureCol(
				db,
				"push_subscriptions",
				"previews",
				"INTEGER NOT NULL DEFAULT 1",
			);
			db.exec(
				"CREATE TABLE IF NOT EXISTS agent_interest (agent_id TEXT PRIMARY KEY, at INTEGER NOT NULL);",
			);
		},
	},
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
	{
		ensure: (db) => {
			ensureCol(db, "messages", "image_refs", "TEXT");
			db.exec(
				"CREATE TABLE IF NOT EXISTS uploaded_images (id TEXT PRIMARY KEY, login TEXT NOT NULL, agent TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL)",
			);
		},
	},
	// 16: archive links retain short names.
	{
		ensure: (db) => {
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
		},
	},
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
	{
		ensure: (db) => {
			if (hasColumn(db, "receipts", "queued_action")) return;
			db.exec(`ALTER TABLE receipts ADD COLUMN queued_action TEXT NOT NULL DEFAULT 'wait';
				UPDATE receipts SET queued_action='retry'
				WHERE state='queued' AND attempt>1 AND (
					detail LIKE 'push failed%' OR detail LIKE 'declined for now%' OR detail LIKE 'redelivering after%'
				);`);
		},
	},
	// 27: session sharing and reply proof columns.
	{
		ensure: (db) => {
			ensureCol(db, "approvals", "conversation_key", "TEXT");
			ensureCol(db, "messages", "origin_operator", "TEXT");
			ensureCol(db, "messages", "reply_refs", "TEXT");
			ensureCol(
				db,
				"receipts",
				"sharing_revoked",
				"INTEGER NOT NULL DEFAULT 0",
			);
			ensureCol(db, "receipts", "reply_operator", "TEXT");
			ensureCol(db, "receipts", "reply_revision", "INTEGER");
			ensureCol(db, "receipts", "proof_required", "INTEGER NOT NULL DEFAULT 0");
		},
	},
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
	ensureSql(`CREATE TABLE IF NOT EXISTS lanes (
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
CREATE INDEX IF NOT EXISTS workflow_runs_at ON workflow_runs(started_at DESC);`),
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

// Migration 35 also needs messages.payload_json; patch step 34 (index 33) to ensure it first.
const m35Tables = MIGRATIONS[33] as EnsureStep;
MIGRATIONS[33] = {
	ensure: (db) => {
		ensureCol(db, "messages", "payload_json", "TEXT");
		m35Tables.ensure(db);
	},
};

/** The schema version this pulsar writes. */
export const SCHEMA_VERSION = 1 + MIGRATIONS.length;

type Row = Record<string, string | number | null>;
type SqlParam = SQLInputValue;

const optStr = (v: unknown): string | null => (v != null ? String(v) : null);
const optNum = (v: unknown): number | null => (v != null ? Number(v) : null);
const bool = (v: unknown, def = 0): boolean => Number(v ?? def) === 1;
const oneOf = <T extends string, F = T>(
	v: unknown,
	allowed: readonly T[],
	fb: F,
): T | F => (allowed.includes(v as T) ? (v as T) : fb);
const jsonArr = (v: unknown): string[] =>
	JSON.parse(String(v || "[]")) as string[];
const jsonParse = <T>(v: unknown): T | null =>
	typeof v === "string" && v ? (JSON.parse(v) as T) : null;
const patchVal = <T>(next: T | undefined, prev: T): T =>
	next !== undefined ? next : prev;

function toMessage(r: Row): Message {
	const payload = jsonParse<HitlPayload>(r.payload_json);
	return {
		id: String(r.id),
		threadId: String(r.thread_id),
		fromId: String(r.from_id),
		fromName: String(r.from_name),
		to: String(r.to_spec),
		body: String(r.body),
		...(typeof r.image_refs === "string" && {
			imageRefs: jsonArr(r.image_refs),
		}),
		...(payload && { payload }),
		priority: r.priority as Message["priority"],
		replyTo: optStr(r.reply_to),
		expectReply: bool(r.expect_reply),
		createdAt: Number(r.created_at),
		...(Number(r.tracked) > 0 ? { tracked: Number(r.tracked) as 1 | 2 } : {}),
	};
}

function toReceipt(r: Row, prefix = ""): Receipt {
	const g = (k: string) => r[`${prefix}${k}`];
	return {
		messageId: String(g("message_id")),
		agentId: String(g("agent_id")),
		agentName: String(g("agent_name")),
		state: g("state") as ReceiptState,
		...(g("ordered_done") === 1 && { orderedDone: true }),
		via: optStr(g("via")),
		detail: optStr(g("detail")),
		updatedAt: Number(g("updated_at")),
		attempt: Number(g("attempt") ?? 1) || 1,
		...(prefix ? {} : { result: optStr(g("result")) }),
	};
}

/** What to do with a queued receipt when its deadline comes due. */
export type QueuedDeliveryAction = "wait" | "retry";

/** A tracked receipt with what the redelivery scheduler needs. */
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

function toPending(r: Row): PendingDelivery {
	return {
		receipt: toReceipt(r),
		queuedAction: r.queued_action as QueuedDeliveryAction,
		tracked: Number(r.tracked) as 1 | 2,
		createdAt: Number(r.created_at),
		dueAt: optNum(r.due_at),
		deliveredGen: optStr(r.delivered_gen),
		ackedAt: optNum(r.acked_at),
		resumeKey: optStr(r.resume_key),
	};
}

const FINAL_SQL = `(${Array.from(FINAL_STATES, (s) => `'${s}'`).join(", ")})`;
// A missing scope keeps the process-level behavior for other harnesses.
const IN_CONVERSATION = "(? = 0 OR r.resume_key IS NULL OR r.resume_key = ?)";
const scopeArgs = (scope?: string | null): [number, string | null] => [
	Number(scope !== undefined),
	scope ?? null,
];

const PENDING_SELECT = `SELECT r.*, m.tracked, m.created_at FROM receipts r
	JOIN messages m ON m.id = r.message_id
	WHERE m.tracked > 0 AND r.sharing_revoked = 0 AND r.state NOT IN ${FINAL_SQL}`;

interface SavedIdentity {
	name: string | null;
	tags: string[];
	/** Stored in the `summary` column (its 1.0 name). */
	activity: string | null;
	inbound: Agent["inbound"] | null;
}

/**
 * Durable state: messages, receipts and self-set identity. Live presence is
 * kept in memory by the daemon, because it is only true while the daemon runs.
 */
export class Store {
	readonly db: DatabaseSyncType;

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

	mapAll<T>(sql: string, map: (r: Row) => T, ...args: SqlParam[]): T[] {
		return this.all(sql, ...args).map(map);
	}

	changes(sql: string, ...args: SqlParam[]): boolean {
		return Number(this.stmt(sql).run(...args).changes) > 0;
	}

	get messageWrites(): number {
		return this.writes;
	}

	get viewVersion(): number {
		return this.writes + this.viewVersionCounter;
	}

	readonly path: string;

	constructor(path: string) {
		this.path = path;
		this.db = new DatabaseSync(path);
		this.db.exec(PRAGMAS);
		this.migrate();
		// Two daemons may open the database at once; the first id written wins.
		this.run(
			"INSERT OR IGNORE INTO meta (key, value) VALUES ('machine_id', ?)",
			randomUUID(),
		);
	}

	/** Makes the DB, WAL, and SHM files user-only (0600) because they hold message and transcript text. */
	async secure(): Promise<void> {
		if (this.path === ":memory:" || this.path === "") return;
		await Promise.all(
			["", "-wal", "-shm"].map((suffix) =>
				chmod(`${this.path}${suffix}`, 0o600).catch((e) => {
					if ((e as NodeJS.ErrnoException).code !== "ENOENT")
						daemonLog(`chmod ${this.path}${suffix}: ${(e as Error).message}`);
				}),
			),
		);
	}

	version(): number {
		return Number(this.one("PRAGMA user_version")?.user_version ?? 0);
	}

	private migrate() {
		this.migrateSteps();
		const ensures = MIGRATIONS.filter(
			(m): m is EnsureStep => typeof m !== "string",
		);
		if (ensures.length === 0 || this.version() < SCHEMA_VERSION) return;
		this.transaction(() => {
			for (const m of ensures) m.ensure(this.db);
		});
	}

	private migrateSteps() {
		while (this.version() < SCHEMA_VERSION) {
			this.transaction(() => {
				const current = this.version();
				if (current === 0) {
					this.db.exec(`${SCHEMA_V1}\nPRAGMA user_version = 1`);
				} else if (current < SCHEMA_VERSION) {
					const step = MIGRATIONS[current - 1]!;
					if (typeof step === "string") this.db.exec(step);
					else step.ensure(this.db);
					this.db.exec(`PRAGMA user_version = ${current + 1}`);
				}
			});
		}
	}

	/** A `meta` value (pool owner, …); null when unset. */
	metaGet(key: string): string | null {
		return optStr(this.one("SELECT value FROM meta WHERE key = ?", key)?.value);
	}

	/** Pool membership entries (allow/deny by Tailscale node id). */
	poolMembers(): PoolMemberRow[] {
		return this.all("SELECT * FROM pool_members ORDER BY name").map((r) => ({
			nodeId: String(r.node_id),
			name: String(r.name),
			login: optStr(r.login),
			verdict: r.verdict === "deny" ? "deny" : "allow",
			at: Number(r.at),
		}));
	}

	setPoolMember(m: PoolMemberRow) {
		this.run(
			`INSERT INTO pool_members (node_id, name, login, verdict, at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(node_id) DO UPDATE SET name = excluded.name, login = excluded.login,
			   verdict = excluded.verdict, at = excluded.at`,
			m.nodeId,
			m.name,
			m.login,
			m.verdict,
			m.at,
		);
	}

	removePoolMember(nodeId: string) {
		this.run("DELETE FROM pool_members WHERE node_id = ?", nodeId);
	}

	receiptIdsWithPrefix(messageId: string, prefix: string): Set<string> {
		return new Set(
			this.all(
				"SELECT agent_id FROM receipts WHERE message_id = ? AND agent_id >= ? AND agent_id < ?",
				messageId,
				prefix,
				`${prefix}\uffff`,
			).map((r) => String(r.agent_id)),
		);
	}

	removePeer(machineId: string) {
		this.run("DELETE FROM peers WHERE machine_id = ?", machineId);
	}

	/** This machine's stable random id, created on first run. */
	machineId(): string {
		if (!this.machine) {
			this.machine = String(
				this.one("SELECT value FROM meta WHERE key = 'machine_id'")!.value,
			);
		}
		return this.machine;
	}

	close() {
		this.closed = true;
		this.stmts.clear();
		this.lineageCache = null;
		this.archivesCache = null;
		this.summariesCache = null;
		this.fullInboxesCache = null;
		this.viewVersionCounter++;
		this.db.close();
	}

	/** Runs `fn` inside an immediate SQLite transaction, rolling back on throw. */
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

	/**
	 * Stores a message. Idempotent: a message id already stored is left as it
	 * is (a copy delivered twice by a peer). True when it was new.
	 */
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
		return this.changes(
			`INSERT OR IGNORE INTO messages (id, thread_id, from_id, from_name, to_spec, body, priority, reply_to, expect_reply, created_at, origin_machine, received_at, tracked, image_refs, reply_refs, origin_operator, payload_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			m.id,
			m.threadId,
			m.fromId,
			m.fromName,
			m.to,
			m.body,
			m.priority,
			m.replyTo,
			m.expectReply ? 1 : 0,
			m.createdAt,
			opts.originMachine ?? null,
			opts.receivedAt ?? m.createdAt,
			m.tracked ?? 0,
			m.imageRefs ? JSON.stringify(m.imageRefs) : null,
			opts.replyRefs ? JSON.stringify(opts.replyRefs) : null,
			opts.originOperator ?? null,
			m.payload ? JSON.stringify(m.payload) : null,
		);
	}

	/** Return references stay in daemon storage and never enter a public Message. */
	addAddressedMessage(message: Message, recipients: string[]) {
		return this.addMessage(message, {
			replyRefs: Object.fromEntries(recipients.map((id) => [id, randomUUID()])),
		});
	}

	revokeSessionDeliveries(agentId: string) {
		this.writes++;
		// A local delivery can be waiting for a child or an attachment before its first receipt.
		this.run(
			`INSERT OR IGNORE INTO receipts(message_id,agent_id,agent_name,state,updated_at,sharing_revoked)
			SELECT m.id, path.key, path.key, 'withdrawn', ?, 1 FROM messages m, json_each(m.reply_refs) path
			WHERE (m.from_id=? OR path.key=?) AND NOT EXISTS (SELECT 1 FROM receipts WHERE message_id=m.id AND agent_id=path.key)`,
			Date.now(),
			agentId,
			agentId,
		);
		this.run(
			`UPDATE receipts SET sharing_revoked=1,
			state=CASE WHEN state IN ('queued','held') THEN 'withdrawn' ELSE state END,
			due_at=NULL WHERE agent_id=? OR message_id IN (SELECT id FROM messages WHERE from_id=?)`,
			agentId,
			agentId,
		);
	}

	deliveryRevoked(messageId: string, agentId: string): boolean {
		return (
			this.one(
				"SELECT sharing_revoked FROM receipts WHERE message_id=? AND agent_id=?",
				messageId,
				agentId,
			)?.sharing_revoked === 1
		);
	}

	requireReplyProof(
		messageId: string,
		agentId: string,
		revision?: number,
		operator?: string | null,
	) {
		this.run(
			"UPDATE receipts SET proof_required=1, reply_revision=?, reply_operator=? WHERE message_id=? AND agent_id=? AND proof_required=0",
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
			operator:
				typeof row?.reply_operator === "string" ? row.reply_operator : null,
			revision:
				typeof row?.reply_revision === "number" ? row.reply_revision : null,
		};
	}

	originOperator(messageId: string): string | null {
		const v = this.one(
			"SELECT origin_operator FROM messages WHERE id=?",
			messageId,
		)?.origin_operator;
		return typeof v === "string" ? v : null;
	}

	replyRefs(messageId: string): Record<string, string> | null {
		return jsonParse<Record<string, string>>(
			this.one("SELECT reply_refs FROM messages WHERE id=?", messageId)
				?.reply_refs,
		);
	}

	saveUploadedImage(
		id: string,
		login: string,
		agent: string,
		image: UploadedImage,
	) {
		this.run(
			"INSERT INTO uploaded_images(id,login,agent,path,mime_type,size,sha256,expires) VALUES(?,?,?,?,?,?,?,?)",
			id,
			login,
			agent,
			image.path,
			image.mimeType,
			image.size,
			image.sha256,
			image.expiresAt,
		);
	}

	uploadedImages(
		ids: string[],
		login: string,
		agent: string,
		now = Date.now(),
	): UploadedImage[] | null {
		const query = this.stmt(
			"SELECT path,mime_type AS mimeType,size,sha256,expires AS expiresAt FROM uploaded_images WHERE id=? AND login=? AND agent=? AND expires>?",
		);
		const images: UploadedImage[] = [];
		for (const id of ids) {
			const image = query.get(id, login, agent, now) as unknown as
				| UploadedImage
				| undefined;
			if (!image) return null;
			images.push(image);
		}
		return images;
	}

	reserveOutgoingMedia(agent: string, digest: string, bytes: number): boolean {
		this.run(
			`INSERT OR IGNORE INTO outgoing_media(agent,digest,bytes)
			SELECT ?,?,? WHERE (SELECT count(*)<256 AND coalesce(sum(bytes),0)+? <= 33554432 FROM outgoing_media WHERE agent=?)`,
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
		this.run(
			"INSERT OR IGNORE INTO outgoing_previews(agent,message_id,upload,ref) VALUES(?,?,?,?)",
			agent,
			messageId,
			ref.upload,
			JSON.stringify(ref),
		);
	}

	outgoingPreviews(agent: string, messageId: string): OutgoingPreview[] {
		return this.all(
			"SELECT ref FROM outgoing_previews WHERE agent=? AND message_id=? AND published=1 ORDER BY rowid",
			agent,
			messageId,
		).map((row) => JSON.parse(String(row.ref)) as OutgoingPreview);
	}

	getMessage(id: string): Message | null {
		return this.mapOne("SELECT * FROM messages WHERE id = ?", toMessage, id);
	}

	/**
	 * Writes a receipt, guarded: within one attempt a final state stays settled.
	 * A confirmation can resolve an unknown handoff, and a recipient can finish after replying.
	 * A higher attempt can reopen other states. An agent ack never falls back to sent/delivered/read.
	 */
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
			Number(r.orderedDone === true),
		);
	}

	/** Save the exact Codex input before invoking its queue API. */
	reserveProviderDelivery(
		messageId: string,
		agentId: string,
		identity: ProviderDelivery | null,
	) {
		if (!identity) {
			this.run(
				`UPDATE receipts SET state='queued', via=NULL, provider_thread=NULL, provider_input=NULL, provider_check_at=NULL
				WHERE message_id=? AND agent_id=? AND via='codex-queue-pending'`,
				messageId,
				agentId,
			);
			return true;
		}
		return this.changes(
			`UPDATE receipts SET state='sent', via='codex-queue-pending',
			 due_at=NULL, provider_thread=?, provider_input=?, provider_check_at=?
			WHERE message_id=? AND agent_id=? AND state IN ('queued','sent') AND provider_input IS NULL`,
			identity.threadId,
			identity.inputId,
			Date.now() + 15_000,
			messageId,
			agentId,
		);
	}

	dueProviderDeliveries(now: number) {
		return this.all(
			`SELECT r.*, COALESCE(m.received_at, m.created_at) AS created_at FROM receipts r JOIN messages m ON m.id=r.message_id
			WHERE provider_check_at <= ? AND state IN ('sent','unknown')
			ORDER BY provider_check_at LIMIT 4`,
			now,
		).map((row) => ({
			receipt: toReceipt(row),
			createdAt: Number(row.created_at),
			identity: {
				threadId: String(row.provider_thread),
				inputId: String(row.provider_input),
			},
		}));
	}

	recheckProviderDelivery(
		r: Receipt,
		identity: ProviderDelivery,
		at: number | null,
	) {
		this.run(
			`UPDATE receipts SET provider_check_at=? WHERE message_id=? AND agent_id=?
			AND provider_thread=? AND provider_input=? AND state IN ('sent','unknown')`,
			at,
			r.messageId,
			r.agentId,
			identity.threadId,
			identity.inputId,
		);
	}

	confirmProviderDelivery(r: Receipt, identity: ProviderDelivery, now: number) {
		return this.changes(
			`UPDATE receipts SET state='delivered', via='codex-queue-consumed',
			detail=NULL, updated_at=?, provider_check_at=NULL, due_at=NULL
			WHERE message_id=? AND agent_id=? AND provider_thread=? AND provider_input=?
			AND state IN ('sent','unknown')`,
			now,
			r.messageId,
			r.agentId,
			identity.threadId,
			identity.inputId,
		);
	}

	recoverNativeHookReceipts() {
		this.run(
			`UPDATE receipts SET state = 'unknown', due_at = NULL, detail = ?, updated_at = ?
			 WHERE state = 'sent' AND via IN ('native-hook','native-wake','codex-queue-pending')
			 AND (instr(agent_id, '/') = 0 OR (instr(agent_id, ':') BETWEEN 1 AND instr(agent_id, '/') - 1
				 AND substr(agent_id, instr(agent_id, '/'), 5) = '/sub:'))`,
			"Delivery unknown: the daemon restarted before the native session confirmed submission.",
			Date.now(),
		);
	}

	forceReceipt(r: Receipt) {
		this.writes++;
		this.run(
			`UPDATE receipts SET state = ?, via = COALESCE(?, via), detail = ?, updated_at = ?,
			   attempt = COALESCE(?, attempt), result = COALESCE(?, result)
			 WHERE message_id = ? AND agent_id = ?`,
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
		this.run("UPDATE messages SET tracked = ? WHERE id = ?", level, messageId);
	}

	receipt(messageId: string, agentId: string): Receipt | null {
		const row = this.one(
			"SELECT * FROM receipts WHERE message_id = ? AND agent_id = ?",
			messageId,
			agentId,
		);
		return row ? toReceipt(row) : null;
	}

	/** Reserves this already-dispatched attempt before the bridge submits native ACP steering. */
	reserveAcpSteer(
		message: string,
		agent: string,
		owner: string,
		harness: "pi" | "dirac",
	): boolean {
		const via = harness === "pi" ? PI_STEER_OWNED : ACP_STEER_OWNED;
		const changed = this.changes(
			`UPDATE receipts SET via = ?, delivered_gen = ?, due_at = ?, detail = ?, updated_at = ?
			 WHERE message_id = ? AND agent_id = ? AND state = 'sent'
			   AND EXISTS (SELECT 1 FROM messages WHERE id = receipts.message_id AND priority = 'urgent')
			   AND (via = 'extension' OR (via = ? AND delivered_gen = ?))`,
			via,
			owner,
			Date.now() + 5_000,
			harness === "pi"
				? "Waiting for Pi to consume the message"
				: "Waiting for Dirac to confirm the whisper",
			Date.now(),
			message,
			agent,
			via,
			owner,
		);
		if (changed) this.writes++;
		return changed;
	}

	acpSteerOwner(message: string, agent: string): string | null {
		return optStr(
			this.one(
				"SELECT delivered_gen FROM receipts WHERE message_id = ? AND agent_id = ? AND state = 'sent' AND via IN (?,?)",
				message,
				agent,
				PI_STEER_OWNED,
				ACP_STEER_OWNED,
			)?.delivered_gen,
		);
	}

	pendingAcpSteers(now: number): { receipt: Receipt; owner: string }[] {
		return this.all(
			"SELECT * FROM receipts WHERE due_at <= ? AND state = 'sent' AND via IN (?,?) ORDER BY due_at LIMIT 200",
			now,
			PI_STEER_OWNED,
			ACP_STEER_OWNED,
		).map((row) => ({
			receipt: toReceipt(row),
			owner: String(row.delivered_gen ?? ""),
		}));
	}

	receiptResumeKey(messageId: string, agentId: string): string | null {
		return optStr(
			this.one(
				"SELECT resume_key FROM receipts WHERE message_id = ? AND agent_id = ?",
				messageId,
				agentId,
			)?.resume_key,
		);
	}

	waitingByResumeKey(key: string): Pick<Receipt, "messageId" | "agentId">[] {
		return this.all(
			"SELECT message_id AS messageId, agent_id AS agentId FROM receipts WHERE resume_key = ? AND state IN ('queued', 'held')",
			key,
		) as unknown as Pick<Receipt, "messageId" | "agentId">[];
	}

	pendingDelivery(messageId: string, agentId: string): PendingDelivery | null {
		const row = this.one(
			`${PENDING_SELECT} AND r.message_id = ? AND r.agent_id = ?`,
			messageId,
			agentId,
		);
		return row ? toPending(row) : null;
	}

	pendingFor(agentId: string): PendingDelivery[] {
		return this.all(
			`${PENDING_SELECT} AND r.agent_id = ? ORDER BY m.created_at, m.rowid`,
			agentId,
		).map(toPending);
	}

	pendingByResumeKey(key: string): PendingDelivery[] {
		return this.all(
			`${PENDING_SELECT} AND r.resume_key = ? ORDER BY m.created_at, m.rowid`,
			key,
		).map(toPending);
	}

	dueDeliveries(now: number, limit = 200): PendingDelivery[] {
		return this.all(
			`${PENDING_SELECT} AND r.due_at IS NOT NULL AND r.due_at <= ? ORDER BY r.due_at, m.created_at, m.rowid LIMIT ?`,
			now,
			limit,
		).map(toPending);
	}

	clearFinalDue() {
		this.run(
			`UPDATE receipts SET due_at = NULL WHERE due_at IS NOT NULL AND state IN ${FINAL_SQL}`,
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
		const cols: [string, SqlParam | undefined][] = [
			["due_at", f.dueAt],
			["queued_action", f.queuedAction],
			["delivered_gen", f.deliveredGen],
			["acked_at", f.ackedAt],
			["resume_key", f.resumeKey],
		];
		const entries = cols.filter(([, v]) => v !== undefined);
		if (entries.length === 0) return;
		this.run(
			`UPDATE receipts SET ${entries.map(([c]) => `${c} = ?`).join(", ")} WHERE message_id = ? AND agent_id = ?`,
			...entries.map(([, v]) => v!),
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

	receiptsFor(messageId: string): Receipt[] {
		return this.mapAll(
			"SELECT * FROM receipts WHERE message_id = ?",
			(r) => toReceipt(r),
			messageId,
		);
	}

	receiptPage(
		messageId: string,
		state: ReceiptState | null,
		offset: number,
		limit: number,
	): Receipt[] {
		return this.mapAll(
			`SELECT * FROM receipts WHERE message_id = ?${state ? " AND state = ?" : ""} ORDER BY agent_name, agent_id LIMIT ? OFFSET ?`,
			(r) => toReceipt(r),
			messageId,
			...(state ? [state] : []),
			limit,
			offset,
		);
	}

	/** Agents with at least `cap` unread messages (one query for a whole page or send). */
	fullInboxes(cap: number): Set<string> {
		if (
			this.fullInboxesCache &&
			this.fullInboxesCache.writes === this.writes &&
			this.fullInboxesCache.cap === cap
		)
			return this.fullInboxesCache.result;
		const result = new Set(
			this.all(
				"SELECT agent_id FROM receipts WHERE state = 'queued' GROUP BY agent_id HAVING COUNT(*) >= ?",
				cap,
			).map((r) => String(r.agent_id)),
		);
		this.fullInboxesCache = { writes: this.writes, cap, result };
		return result;
	}

	/** Small daemon state in the `meta` table, by key prefix (`session:`). */
	metaByPrefix(prefix: string): Array<{ key: string; value: string }> {
		return this.all(
			"SELECT key, value FROM meta WHERE key >= ? AND key < ?",
			prefix,
			`${prefix}\uffff`,
		).map((r) => ({ key: String(r.key), value: String(r.value) }));
	}

	metaSet(key: string, value: string) {
		this.run(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			key,
			value,
		);
	}

	metaSetOnce(key: string, value: string): boolean {
		return this.changes(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
			key,
			value,
		);
	}

	metaDelete(key: string) {
		this.run("DELETE FROM meta WHERE key = ?", key);
	}

	audit(row: {
		principal: string;
		op: string;
		target: string | null;
		detail: string | null;
		ok: boolean;
		at?: number;
	}) {
		this.run(
			"INSERT INTO audit (at, principal, op, target, detail, ok) VALUES (?, ?, ?, ?, ?, ?)",
			row.at ?? Date.now(),
			row.principal,
			row.op,
			row.target,
			row.detail,
			row.ok ? 1 : 0,
		);
	}

	/** The newest audit rows, newest first. */
	auditLog(limit = 50): Array<{
		at: number;
		principal: string;
		op: string;
		target: string | null;
		detail: string | null;
		ok: boolean;
	}> {
		return this.all("SELECT * FROM audit ORDER BY id DESC LIMIT ?", limit).map(
			(r) => ({
				at: Number(r.at),
				principal: String(r.principal),
				op: String(r.op),
				target: optStr(r.target),
				detail: optStr(r.detail),
				ok: bool(r.ok),
			}),
		);
	}

	receiptTotals(messageId: string): Partial<Record<ReceiptState, number>> {
		const totals: Partial<Record<ReceiptState, number>> = {};
		for (const r of this.all(
			"SELECT state, COUNT(*) AS n FROM receipts WHERE message_id = ? GROUP BY state",
			messageId,
		))
			totals[r.state as ReceiptState] = Number(r.n);
		return totals;
	}

	/** Messages the human operator sent to an agent from the app, newest first. */
	fromHumansTo(agentId: string, limit = 5): Message[] {
		return this.all(
			`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id
			 WHERE r.agent_id = ? AND (m.from_id LIKE 'user:%' OR m.from_id LIKE '%/user:%')
			 ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
			agentId,
			limit,
		).map(toMessage);
	}

	confirmTranscriptDelivery(
		agentId: string,
		messageId: string,
		attempt: number,
	) {
		if (
			this.changes(
				`UPDATE receipts SET state = 'delivered', updated_at = ?
				 WHERE agent_id = ? AND message_id = ? AND attempt = ? AND state = 'sent'
				 AND (via IS NULL OR via NOT IN (?, ?))`,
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
	): Message[] {
		return this.all(
			`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id
			 WHERE r.agent_id = ? AND r.state = 'queued' AND ${IN_CONVERSATION}
			 AND (? IS NULL OR (m.created_at, m.rowid) >
			   (SELECT created_at, rowid FROM messages WHERE id = ? AND created_at = ?))
			 ORDER BY m.created_at, m.rowid LIMIT ?`,
			agentId,
			...scopeArgs(scope),
			after?.id ?? null,
			after?.id ?? null,
			after?.createdAt ?? null,
			limit,
		).map(toMessage);
	}

	unreadCount(agentId: string, scope?: string | null): number {
		return Number(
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
			`UPDATE receipts SET state = 'read', updated_at = ?
			 WHERE agent_id = ? AND message_id = ? AND state IN ('queued', 'delivered', 'held')`,
		);
		for (const id of messageIds) s.run(now, agentId, id);
	}

	markReplied(agentId: string, messageId: string, now: number) {
		this.writes++;
		this.run(
			"UPDATE receipts SET state = 'replied', updated_at = ? WHERE agent_id = ? AND message_id = ? AND state <> 'done'",
			now,
			agentId,
			messageId,
		);
	}

	held(agentId: string, scope?: string | null): Message[] {
		return this.mapAll(
			`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id
			 WHERE r.agent_id = ? AND r.state = 'held' AND ${IN_CONVERSATION}
			 ORDER BY m.created_at, m.rowid`,
			toMessage,
			agentId,
			...scopeArgs(scope),
		);
	}

	/**
	 * An agent's receipts that may not be in its conversation yet (waiting,
	 * held, handed to the harness), oldest first (the queue strip, src/service/queue.ts).
	 */
	queueFor(
		agentId: string,
		limit = 200,
		scope?: string | null,
	): {
		message: Message;
		receipt: Receipt;
		dueAt: number | null;
		queuedAction: QueuedDeliveryAction;
	}[] {
		return this.all(
			`SELECT m.*, r.message_id AS r_message_id, r.agent_id AS r_agent_id,
			   r.agent_name AS r_agent_name, r.state AS r_state, r.via AS r_via,
			   r.detail AS r_detail, r.updated_at AS r_updated_at,
			   r.attempt AS r_attempt, r.due_at AS r_due_at, r.queued_action
			 FROM messages m JOIN receipts r ON r.message_id = m.id
			 WHERE r.agent_id = ? AND r.state IN ('queued', 'held', 'sent')
			 AND ${IN_CONVERSATION}
			 ORDER BY m.created_at, m.rowid LIMIT ?`,
			agentId,
			...scopeArgs(scope),
			limit,
		).map((r) => ({
			message: toMessage(r),
			receipt: toReceipt(r, "r_"),
			dueAt: optNum(r.r_due_at),
			queuedAction: r.queued_action as QueuedDeliveryAction,
		}));
	}

	withdrawReceipt(
		messageId: string,
		agentId: string,
		detail: string,
		now: number,
	): boolean {
		this.writes++;
		return this.changes(
			`UPDATE receipts SET state = 'withdrawn', via = 'operator', detail = ?,
			   updated_at = ?, due_at = NULL
			 WHERE message_id = ? AND agent_id = ? AND state IN ('queued', 'held')`,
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
		this.run(
			"UPDATE messages SET body = ?, image_refs = ? WHERE id = ?",
			body,
			refs?.length ? JSON.stringify(refs) : null,
			messageId,
		);
		if (old?.body.includes("Attached: ")) {
			const kept = new Set(splitAttached(body).files.map((f) => f.path));
			for (const file of splitAttached(old.body).files) {
				const id = attachedUploadId(file.path);
				if (id && !kept.has(file.path))
					this.run(
						"DELETE FROM outgoing_previews WHERE message_id=? AND upload=? AND published=0",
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
		this.run("DELETE FROM receipts WHERE agent_id = ?", fromAgentId);
	}

	repliesTo(messageId: string): Message[] {
		return this.mapAll(
			"SELECT * FROM messages WHERE reply_to = ? ORDER BY created_at ASC",
			toMessage,
			messageId,
		);
	}

	thread(
		threadId: string,
		limit = 200,
		agentId: string | null = null,
	): Message[] {
		return this.mapAll(
			agentId
				? `SELECT m.* FROM messages m WHERE thread_id = ?
				   AND (m.from_id = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.agent_id = ?))
				   ORDER BY m.created_at ASC LIMIT ?`
				: "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?",
			toMessage,
			threadId,
			...(agentId ? [agentId, agentId] : []),
			limit,
		);
	}

	/** Search messages an agent sent or received. Empty query = most recent. */
	search(agentId: string | null, query: string, limit = 50): Message[] {
		const like = `%${query.replace(/[%_]/g, "\\$&")}%`;
		return this.mapAll(
			agentId
				? `SELECT DISTINCT m.* FROM messages m LEFT JOIN receipts r ON r.message_id = m.id
				   WHERE (m.from_id = ? OR r.agent_id = ?) AND m.body LIKE ? ESCAPE '\\'
				   ORDER BY m.created_at DESC LIMIT ?`
				: "SELECT * FROM messages WHERE body LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?",
			toMessage,
			...(agentId ? [agentId, agentId] : []),
			like,
			limit,
		);
	}

	assignedName(
		agentId: string,
	): { name: string; base: string | null } | undefined {
		return this.one(
			"SELECT name,base FROM agent_names WHERE agent_id=?",
			agentId,
		) as { name: string; base: string | null } | undefined;
	}
	nameOwner(name: string): string | null {
		return optStr(
			this.one("SELECT agent_id FROM agent_names WHERE name=?", name)?.agent_id,
		);
	}
	assignName(agentId: string, base: string, name: string) {
		this.run(
			"INSERT INTO agent_names(agent_id,base,name) VALUES (?,?,?) ON CONFLICT(agent_id) DO UPDATE SET base=excluded.base,name=excluded.name",
			agentId,
			base,
			name,
		);
	}
	releaseName(agentId: string) {
		this.run("DELETE FROM agent_names WHERE agent_id=?", agentId);
	}
	releaseAbsentNames(liveIds: string[]) {
		this.run(
			"DELETE FROM agent_names WHERE agent_id NOT IN (SELECT value FROM json_each(?))",
			JSON.stringify(liveIds),
		);
	}

	saveIdentity(agentId: string, id: SavedIdentity, now: number) {
		this.run(
			`INSERT INTO identities (agent_id, name, tags, summary, inbound, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET name = excluded.name, tags = excluded.tags,
			   summary = excluded.summary, inbound = excluded.inbound, updated_at = excluded.updated_at`,
			agentId,
			id.name,
			JSON.stringify(id.tags),
			id.activity,
			id.inbound,
			now,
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
			const parsed: unknown = JSON.parse(String(row.tags));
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
		this.run(
			"DELETE FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE created_at < ?)",
			cutoff,
		);
		this.run(
			"DELETE FROM outgoing_previews WHERE published=0 AND message_id IN (SELECT id FROM messages WHERE created_at < ?)",
			cutoff,
		);
		this.run("DELETE FROM messages WHERE created_at < ?", cutoff);
		this.run("DELETE FROM uploaded_images WHERE expires <= ?", now);
	}

	// --- Federation (the pool): message origin, outbox, peers ---

	originOf(messageId: string): string | null {
		return optStr(
			this.one("SELECT origin_machine FROM messages WHERE id = ?", messageId)
				?.origin_machine,
		);
	}

	/** Queues (or widens) one message for agents on a peer machine. */
	outboxAdd(
		peer: string,
		messageId: string,
		targetIds: string[],
		now: number,
		expiresAt: number,
		sender: string | null = null,
	) {
		const existing = this.one(
			"SELECT target_ids FROM outbox WHERE peer_machine = ? AND message_id = ?",
			peer,
			messageId,
		);
		const ids = existing
			? [...new Set([...jsonArr(existing.target_ids), ...targetIds])]
			: targetIds;
		this.run(
			`INSERT INTO outbox (peer_machine, message_id, target_ids, attempts, next_attempt_at, created_at, expires_at, sender)
			 VALUES (?, ?, ?, 0, ?, ?, ?, ?)
			 ON CONFLICT(peer_machine, message_id) DO UPDATE SET
			   target_ids = excluded.target_ids, next_attempt_at = excluded.next_attempt_at,
			   sender = COALESCE(excluded.sender, outbox.sender)`,
			peer,
			messageId,
			JSON.stringify(ids),
			now,
			now,
			expiresAt,
			sender,
		);
	}

	outboxDue(peer: string, now: number, limit = 200): OutboxEntry[] {
		return this.mapAll(
			"SELECT * FROM outbox WHERE peer_machine = ? AND next_attempt_at <= ? ORDER BY created_at LIMIT ?",
			toOutbox,
			peer,
			now,
			limit,
		);
	}

	outboxDuePeers(now: number): string[] {
		return this.all(
			"SELECT DISTINCT peer_machine FROM outbox WHERE next_attempt_at <= ?",
			now,
		).map((r) => String(r.peer_machine));
	}

	outboxFor(peer: string): OutboxEntry[] {
		return this.mapAll(
			"SELECT * FROM outbox WHERE peer_machine = ? ORDER BY created_at",
			toOutbox,
			peer,
		);
	}

	/** A done receipt must not close the reply path before the reply has reached its peer. */
	hasOutgoingReply(peer: string, messageId: string, fromId: string): boolean {
		return Boolean(
			this.one(
				`SELECT 1 FROM messages m JOIN outbox o ON o.message_id = m.id
				 WHERE m.reply_to = ? AND m.from_id = ? AND o.peer_machine = ? LIMIT 1`,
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

	outboxIsSending(peer: string, messageId: string): boolean {
		return this.outboxSending.has(`${peer}\0${messageId}`);
	}

	outboxDone(peer: string, messageId: string) {
		this.run(
			"DELETE FROM outbox WHERE peer_machine = ? AND message_id = ?",
			peer,
			messageId,
		);
	}

	outboxRetry(peer: string, messageId: string, next: number, error: string) {
		this.run(
			`UPDATE outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
			 WHERE peer_machine = ? AND message_id = ?`,
			next,
			error.slice(0, 500),
			peer,
			messageId,
		);
	}

	outboxDropTarget(peer: string, messageId: string, targetId: string): boolean {
		// Already on the wire: the peer may deliver it, so it can't be dropped.
		if (this.outboxIsSending(peer, messageId)) return false;
		const row = this.one(
			"SELECT target_ids FROM outbox WHERE peer_machine = ? AND message_id = ?",
			peer,
			messageId,
		);
		if (!row) return false;
		const ids = jsonArr(row.target_ids);
		if (!ids.includes(targetId)) return false;
		const left = ids.filter((id) => id !== targetId);
		this.writes++;
		if (left.length === 0) this.outboxDone(peer, messageId);
		else
			this.run(
				"UPDATE outbox SET target_ids = ? WHERE peer_machine = ? AND message_id = ?",
				JSON.stringify(left),
				peer,
				messageId,
			);
		return true;
	}

	outboxWake(peer: string, now: number) {
		this.run(
			"UPDATE outbox SET next_attempt_at = ? WHERE peer_machine = ?",
			now,
			peer,
		);
	}

	outboxExpire(now: number): OutboxEntry[] {
		const rows = this.mapAll(
			"SELECT * FROM outbox WHERE expires_at <= ?",
			toOutbox,
			now,
		);
		if (rows.length) this.run("DELETE FROM outbox WHERE expires_at <= ?", now);
		return rows;
	}

	trackSet(t: TrackedCopy) {
		this.run(
			`INSERT INTO fed_tracking (message_id, machine_id, targets, sig, until) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(message_id) DO UPDATE SET machine_id = excluded.machine_id,
			   targets = excluded.targets, sig = excluded.sig, until = excluded.until`,
			t.messageId,
			t.machineId,
			JSON.stringify(t.targets),
			t.sig,
			t.until,
		);
	}

	trackSig(messageId: string, sig: string) {
		this.run(
			"UPDATE fed_tracking SET sig = ? WHERE message_id = ?",
			sig,
			messageId,
		);
	}

	tracked(now: number): TrackedCopy[] {
		this.run("DELETE FROM fed_tracking WHERE until < ?", now);
		return this.all("SELECT * FROM fed_tracking").map((r) => ({
			messageId: String(r.message_id),
			machineId: String(r.machine_id),
			targets: jsonArr(r.targets),
			sig: String(r.sig),
			until: Number(r.until),
		}));
	}

	savePeer(p: PeerRecord, now: number) {
		this.run(
			`INSERT INTO peers (machine_id, name, node, dns_name, allowed, pulsar_version, fed_protocol, last_seen, created_at, port)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(machine_id) DO UPDATE SET
			   name = excluded.name, node = excluded.node, dns_name = excluded.dns_name,
			   allowed = excluded.allowed, pulsar_version = excluded.pulsar_version,
			   fed_protocol = excluded.fed_protocol, last_seen = excluded.last_seen,
			   port = COALESCE(peers.port, excluded.port)`,
			p.machineId,
			p.name,
			p.node,
			p.dnsName,
			p.allowed ? 1 : 0,
			p.pulsarVersion,
			JSON.stringify(p.fedProtocol),
			p.lastSeen,
			now,
			p.port ?? null,
		);
	}

	peers(): PeerRecord[] {
		return this.all("SELECT * FROM peers ORDER BY name").map((r) => ({
			machineId: String(r.machine_id),
			name: String(r.name),
			node: optStr(r.node),
			dnsName: optStr(r.dns_name),
			port: optNum(r.port),
			allowed: bool(r.allowed),
			pulsarVersion: optStr(r.pulsar_version),
			fedProtocol: jsonParse<[number, number]>(r.fed_protocol),
			lastSeen: Number(r.last_seen),
		}));
	}

	private loadLineage(): Map<string, AgentLineage> {
		if (!this.lineageCache) {
			const map = new Map<string, AgentLineage>();
			for (const r of this.all(
				"SELECT agent_id, parent_id, kind FROM agent_lineage",
			)) {
				map.set(String(r.agent_id), {
					parentId: String(r.parent_id),
					kind: String(r.kind) as AgentLineage["kind"],
				});
			}
			this.lineageCache = map;
		}
		return this.lineageCache;
	}

	private loadArchives(): Set<string> {
		if (!this.archivesCache) {
			this.archivesCache = new Set(
				this.all("SELECT agent_id FROM agent_archives").map((r) =>
					String(r.agent_id),
				),
			);
		}
		return this.archivesCache;
	}

	setLineage(
		agentId: string,
		parentId: string,
		kind: "spawn" | "fork" | "handoff",
		now = Date.now(),
	) {
		this.run(
			`INSERT INTO agent_lineage (agent_id, parent_id, kind, created_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET
			   parent_id = excluded.parent_id, kind = excluded.kind, created_at = excluded.created_at`,
			agentId,
			parentId,
			kind,
			now,
		);
		this.lineageCache?.set(agentId, { parentId, kind });
		this.viewVersionCounter++;
	}

	getLineage(agentId: string): AgentLineage | null {
		return this.loadLineage().get(agentId) ?? null;
	}

	lineageChildren(parentId: string): string[] {
		return this.all(
			"SELECT agent_id FROM agent_lineage WHERE parent_id = ? ORDER BY created_at DESC",
			parentId,
		).map((r) => String(r.agent_id));
	}

	isDescendantAgent(ancestorId: string, targetId: string): boolean {
		if (!ancestorId || !targetId || ancestorId === targetId) return false;
		const seen = new Set<string>([targetId]);
		let current: string | null = targetId;
		for (let i = 0; i < 64 && current; i++) {
			const parent: string | null = this.getLineage(current)?.parentId ?? null;
			if (!parent) return false;
			if (parent === ancestorId) return true;
			if (seen.has(parent)) return false;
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
		this.run(
			`INSERT INTO agent_archives (agent_id, archived_at, archived_by)
			 VALUES (?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET archived_at = excluded.archived_at, archived_by = excluded.archived_by`,
			agentId,
			now,
			archivedBy,
		);
		this.archivesCache?.add(agentId);
		this.viewVersionCounter++;
	}

	unarchiveAgent(agentId: string): boolean {
		const changed = this.changes(
			"DELETE FROM agent_archives WHERE agent_id = ?",
			agentId,
		);
		if (changed) {
			this.archivesCache?.delete(agentId);
			this.viewVersionCounter++;
		}
		return changed;
	}

	isArchived(agentId: string): boolean {
		return this.loadArchives().has(agentId);
	}

	archivedAgentIds(): Set<string> {
		return new Set(this.loadArchives());
	}

	listProfiles(): AgentProfile[] {
		return this.mapAll(
			"SELECT * FROM agent_profiles ORDER BY LOWER(name), updated_at DESC",
			toProfile,
		);
	}

	getProfile(idOrName: string): AgentProfile | null {
		const key = idOrName.trim();
		return key
			? this.mapOne(
					"SELECT * FROM agent_profiles WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1",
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
		const existingByName = this.one(
			"SELECT id FROM agent_profiles WHERE LOWER(name) = LOWER(?)",
			name,
		);
		const id =
			input.id?.trim() ||
			(existingByName
				? String(existingByName.id)
				: `prof_${randomUUID().replaceAll("-", "").slice(0, 12)}`);
		if (existingByName && String(existingByName.id) !== id) {
			throw new Error(`A profile named "${name}" already exists.`);
		}
		const tags = Array.isArray(input.tags)
			? input.tags.map((t) => t.trim()).filter(Boolean)
			: [];
		this.run(
			`INSERT INTO agent_profiles
			 (id, name, harness, model, effort, mode, worktree, copy_env, tags, prompt_prefix, setup_cmd, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = excluded.name, harness = excluded.harness, model = excluded.model,
			   effort = excluded.effort, mode = excluded.mode, worktree = excluded.worktree,
			   copy_env = excluded.copy_env, tags = excluded.tags, prompt_prefix = excluded.prompt_prefix,
			   setup_cmd = excluded.setup_cmd, updated_at = excluded.updated_at`,
			id,
			name,
			input.harness ?? null,
			input.model ?? null,
			input.effort ?? null,
			input.mode ?? null,
			input.worktree ? 1 : 0,
			input.copyEnv ? 1 : 0,
			JSON.stringify(tags),
			input.promptPrefix ?? null,
			input.setupCmd ?? null,
			now,
		);
		return this.getProfile(id)!;
	}

	deleteProfile(idOrName: string): boolean {
		const key = idOrName.trim();
		return key
			? this.changes(
					"DELETE FROM agent_profiles WHERE id = ? OR LOWER(name) = LOWER(?)",
					key,
					key,
				)
			: false;
	}

	getProjectPrefs(root: string): ProjectPrefs | null {
		const r = this.one("SELECT * FROM project_prefs WHERE root = ?", root);
		return r
			? {
					root: String(r.root),
					defaultProfileId: optStr(r.default_profile_id),
					copyEnv: bool(r.copy_env),
					setupCmd: optStr(r.setup_cmd),
					updatedAt: Number(r.updated_at),
				}
			: null;
	}

	setProjectPrefs(
		prefs: Omit<ProjectPrefs, "updatedAt">,
		now = Date.now(),
	): ProjectPrefs {
		this.run(
			`INSERT INTO project_prefs (root, default_profile_id, copy_env, setup_cmd, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(root) DO UPDATE SET
			   default_profile_id = excluded.default_profile_id,
			   copy_env = excluded.copy_env, setup_cmd = excluded.setup_cmd, updated_at = excluded.updated_at`,
			prefs.root,
			prefs.defaultProfileId ?? null,
			prefs.copyEnv ? 1 : 0,
			prefs.setupCmd ?? null,
			now,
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
		this.run(
			`INSERT OR REPLACE INTO turn_checkpoints
			 (id, agent_id, agent_name, cwd, repo_root, turn_id, event_id, label, ref, commit_sha, tree_sha, head_sha, files_changed, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			cp.id,
			cp.agentId,
			cp.agentName,
			cp.cwd,
			cp.repoRoot,
			cp.turnId ?? null,
			cp.eventId ?? null,
			cp.label ?? null,
			cp.ref,
			cp.commitSha,
			cp.treeSha,
			cp.headSha ?? null,
			cp.filesChanged,
			cp.createdAt,
		);
	}

	listCheckpoints(agentId: string, limit = 30) {
		return this.mapAll(
			"SELECT * FROM turn_checkpoints WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?",
			toCheckpoint,
			agentId,
			limit,
		);
	}

	getCheckpoint(idOrRef: string, agentId?: string) {
		return this.mapOne(
			`SELECT * FROM turn_checkpoints WHERE (id = ? OR ref = ?)${agentId ? " AND agent_id = ?" : ""} LIMIT 1`,
			toCheckpoint,
			idOrRef,
			idOrRef,
			...(agentId ? [agentId] : []),
		);
	}

	/** Deletes oldest checkpoints beyond `keep`, returning deleted rows for git ref cleanup. */
	pruneCheckpoints(agentId: string, keep = 30) {
		const rows = this.all(
			"SELECT * FROM turn_checkpoints WHERE agent_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?",
			agentId,
			keep,
		);
		if (!rows.length) return [];
		for (const r of rows)
			this.run("DELETE FROM turn_checkpoints WHERE id = ?", String(r.id));
		return rows.map(toCheckpoint);
	}

	recordCommitAttribution(attr: {
		sha: string;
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
	}) {
		this.run(
			`INSERT INTO commit_attributions
			 (sha, repo_root, agent_id, agent_name, harness, machine, branch, turn_id, event_id, summary, recorded_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(sha) DO UPDATE SET
			   branch = COALESCE(excluded.branch, commit_attributions.branch),
			   turn_id = COALESCE(excluded.turn_id, commit_attributions.turn_id),
			   event_id = COALESCE(excluded.event_id, commit_attributions.event_id),
			   summary = COALESCE(excluded.summary, commit_attributions.summary)`,
			attr.sha,
			attr.repoRoot,
			attr.agentId,
			attr.agentName,
			attr.harness,
			attr.machine,
			attr.branch ?? null,
			attr.turnId ?? null,
			attr.eventId ?? null,
			attr.summary ?? null,
			attr.recordedAt,
		);
	}

	getCommitAttribution(shaOrPrefix: string, repoRoot?: string) {
		const cleanSha = shaOrPrefix.trim().toLowerCase();
		if (!/^[0-9a-f]{4,64}$/.test(cleanSha)) return null;
		const cleanRoot = repoRoot?.trim() || undefined;
		return this.mapOne(
			`SELECT * FROM commit_attributions WHERE ${cleanRoot ? "repo_root = ? AND " : ""}(sha = ? OR sha LIKE ?) ORDER BY recorded_at DESC LIMIT 1`,
			toAttribution,
			...(cleanRoot ? [cleanRoot] : []),
			cleanSha,
			`${cleanSha}%`,
		);
	}

	listAgentCommits(agentId: string, limit = 20) {
		return this.mapAll(
			"SELECT * FROM commit_attributions WHERE agent_id = ? ORDER BY recorded_at DESC LIMIT ?",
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
		this.run(
			`INSERT INTO agent_summaries (agent_id, summary, turn_id, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET
			   summary = excluded.summary,
			   turn_id = COALESCE(excluded.turn_id, agent_summaries.turn_id),
			   updated_at = excluded.updated_at`,
			agentId,
			cleanSummary,
			turnId ?? null,
			Date.now(),
		);
	}

	getAgentSummary(agentId: string): string | undefined {
		return this.loadSummariesCache().get(agentId);
	}

	private loadSummariesCache(): Map<string, string> {
		if (!this.summariesCache) {
			const map = new Map<string, string>();
			for (const r of this.all("SELECT agent_id, summary FROM agent_summaries"))
				map.set(String(r.agent_id), String(r.summary));
			this.summariesCache = map;
		}
		return this.summariesCache;
	}

	// ------------------------------------------------------------ bus rooms

	private touchRoom(slug: string, now = Date.now()) {
		this.run("UPDATE rooms SET updated_at = ? WHERE slug = ?", now, slug);
	}

	upsertRoom(
		input: Pick<StoredRoom, "slug" | "title" | "createdBy" | "createdByName"> &
			Partial<Pick<StoredRoom, "goal" | "kind">> & { now?: number },
	): { room: StoredRoom; created: boolean } {
		const now = input.now ?? Date.now();
		const created = !this.getRoom(input.slug);
		this.run(
			`INSERT INTO rooms (slug, title, goal, kind, created_by, created_by_name, archived, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
			 ON CONFLICT(slug) DO UPDATE SET
			   title = CASE WHEN length(excluded.title) > 0 THEN excluded.title ELSE rooms.title END,
			   goal = COALESCE(excluded.goal, rooms.goal),
			   kind = COALESCE(excluded.kind, rooms.kind),
			   archived = 0,
			   updated_at = excluded.updated_at`,
			input.slug,
			input.title,
			input.goal ?? null,
			input.kind ?? "room",
			input.createdBy,
			input.createdByName,
			now,
			now,
		);
		return { room: this.getRoom(input.slug)!, created };
	}

	updateRoom(
		slug: string,
		patch: Partial<Pick<StoredRoom, "title" | "goal" | "kind" | "archived">>,
	): StoredRoom | null {
		const existing = this.getRoom(slug);
		if (!existing) return null;
		this.run(
			"UPDATE rooms SET title = ?, goal = ?, kind = ?, archived = ?, updated_at = ? WHERE slug = ?",
			patchVal(patch.title, existing.title),
			patchVal(patch.goal, existing.goal),
			patchVal(patch.kind, existing.kind),
			patchVal(patch.archived, existing.archived) ? 1 : 0,
			Date.now(),
			slug,
		);
		return this.getRoom(slug);
	}

	archiveRoom(slug: string, archived = true): StoredRoom | null {
		return this.updateRoom(slug, { archived });
	}

	getRoom(slug: string): StoredRoom | null {
		return this.mapOne(
			"SELECT * FROM rooms WHERE slug = ? LIMIT 1",
			toRoom,
			slug,
		);
	}

	listRooms(includeArchived = false): StoredRoom[] {
		return this.mapAll(
			includeArchived
				? "SELECT * FROM rooms ORDER BY archived ASC, updated_at DESC"
				: "SELECT * FROM rooms WHERE archived = 0 ORDER BY updated_at DESC",
			toRoom,
		);
	}

	upsertRoomMember(
		input: Pick<RoomMemberInfo, "roomSlug" | "memberId" | "memberName"> &
			Partial<Pick<RoomMemberInfo, "role" | "joinedAt">>,
	) {
		this.run(
			`INSERT INTO room_members (room_slug, member_id, member_name, role, joined_at, last_read_seq)
			 VALUES (?, ?, ?, ?, ?, 0)
			 ON CONFLICT(room_slug, member_id) DO UPDATE SET
			   member_name = excluded.member_name,
			   role = COALESCE(excluded.role, room_members.role)`,
			input.roomSlug,
			input.memberId,
			input.memberName,
			input.role ?? "member",
			input.joinedAt ?? Date.now(),
		);
	}

	removeRoomMember(roomSlug: string, memberId: string): boolean {
		return this.changes(
			"DELETE FROM room_members WHERE room_slug = ? AND member_id = ?",
			roomSlug,
			memberId,
		);
	}

	getRoomMember(roomSlug: string, memberId: string): RoomMemberInfo | null {
		return this.mapOne(
			"SELECT * FROM room_members WHERE room_slug = ? AND member_id = ? LIMIT 1",
			toRoomMember,
			roomSlug,
			memberId,
		);
	}

	listRoomMembers(roomSlug: string): RoomMemberInfo[] {
		return this.mapAll(
			"SELECT * FROM room_members WHERE room_slug = ? ORDER BY joined_at ASC",
			toRoomMember,
			roomSlug,
		);
	}

	updateRoomMemberReadSeq(roomSlug: string, memberId: string, seq: number) {
		this.run(
			"UPDATE room_members SET last_read_seq = MAX(last_read_seq, ?) WHERE room_slug = ? AND member_id = ?",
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
			const row = this.one(
				"SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE room_slug = ?",
				input.roomSlug,
			);
			const seq = Number(row?.max_seq ?? 0) + 1;
			const mentions = input.mentions ?? [];
			this.run(
				`INSERT INTO room_messages
				 (id, room_slug, seq, from_id, from_name, from_harness, from_kind, body, mentions_json, reply_to, pinned, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				input.id,
				input.roomSlug,
				seq,
				input.fromId,
				input.fromName,
				input.fromHarness ?? null,
				input.fromKind ?? "agent",
				input.body,
				JSON.stringify(mentions),
				input.replyTo ?? null,
				input.pinned ? 1 : 0,
				now,
			);
			this.touchRoom(input.roomSlug, now);
			return {
				id: input.id,
				roomSlug: input.roomSlug,
				seq,
				fromId: input.fromId,
				fromName: input.fromName,
				...(input.fromHarness ? { fromHarness: input.fromHarness } : {}),
				fromKind: input.fromKind ?? "agent",
				body: input.body,
				mentions,
				replyTo: input.replyTo ?? null,
				pinned: Boolean(input.pinned),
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
		return this.mapAll(
			`SELECT * FROM room_messages WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
			toRoomMessage,
			...params,
			opts?.limit ?? 100,
		).reverse();
	}

	getRoomMessage(id: string): RoomMessageInfo | null {
		return this.mapOne(
			"SELECT * FROM room_messages WHERE id = ? LIMIT 1",
			toRoomMessage,
			id,
		);
	}

	setRoomMessagePinned(id: string, pinned: boolean): RoomMessageInfo | null {
		if (
			!this.changes(
				"UPDATE room_messages SET pinned = ? WHERE id = ?",
				pinned ? 1 : 0,
				id,
			)
		)
			return null;
		const msg = this.getRoomMessage(id);
		if (msg) this.touchRoom(msg.roomSlug);
		return msg;
	}

	roomCounts(roomSlug: string): {
		memberCount: number;
		messageCount: number;
		pinnedCount: number;
		latestMessage: RoomMessageInfo | null;
	} {
		const mRow = this.one(
			"SELECT COUNT(*) AS n FROM room_members WHERE room_slug = ?",
			roomSlug,
		);
		const cRow = this.one(
			"SELECT COUNT(*) AS n, COALESCE(SUM(pinned), 0) AS p FROM room_messages WHERE room_slug = ?",
			roomSlug,
		);
		return {
			memberCount: Number(mRow?.n ?? 0),
			messageCount: Number(cRow?.n ?? 0),
			pinnedCount: Number(cRow?.p ?? 0),
			latestMessage: this.listRoomMessages(roomSlug, { limit: 1 })[0] ?? null,
		};
	}

	// Bus Task Lanes

	private touchLane(slug: string, now: number) {
		this.run("UPDATE lanes SET updated_at = ? WHERE slug = ?", now, slug);
	}

	createLane(
		input: Pick<
			LaneSummary,
			"slug" | "title" | "goal" | "roomSlug" | "createdBy"
		> & { now: number },
	): LaneSummary {
		this.run(
			`INSERT INTO lanes (slug, title, goal, room_slug, created_by, created_at, updated_at, archived_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
			input.slug,
			input.title,
			input.goal,
			input.roomSlug,
			input.createdBy,
			input.now,
			input.now,
		);
		return this.getLane(input.slug)!;
	}

	getLane(slug: string): LaneSummary | null {
		const r = this.one("SELECT * FROM lanes WHERE slug = ? LIMIT 1", slug);
		return r ? toLaneSummary(r, this.laneCounts(slug)) : null;
	}

	listLanes(opts: { includeArchived?: boolean } = {}): LaneSummary[] {
		const rows = this.all(
			opts.includeArchived
				? "SELECT * FROM lanes ORDER BY updated_at DESC"
				: "SELECT * FROM lanes WHERE archived_at IS NULL ORDER BY updated_at DESC",
		);
		return rows.map((r) => toLaneSummary(r, this.laneCounts(String(r.slug))));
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
			const n = Number(r.n ?? 0);
			const st = String(r.status) as LaneTaskStatus;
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
		this.run(
			`INSERT INTO lane_tasks
			 (id, lane_slug, title, description, status, priority, deps, files, owner_id, owner_name, lease_until, attempts, max_attempts, result, error, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, NULL, 0, ?, NULL, NULL, ?, ?)`,
			input.id,
			input.laneSlug,
			input.title,
			input.description,
			input.priority,
			JSON.stringify(input.deps),
			JSON.stringify(input.files),
			input.maxAttempts,
			input.now,
			input.now,
		);
		this.touchLane(input.laneSlug, input.now);
		return this.getLaneTask(input.id)!;
	}

	getLaneTask(id: string): LaneTaskInfo | null {
		return this.mapOne(
			"SELECT * FROM lane_tasks WHERE id = ? LIMIT 1",
			toLaneTask,
			id,
		);
	}

	listLaneTasks(laneSlug: string): LaneTaskInfo[] {
		return this.mapAll(
			"SELECT * FROM lane_tasks WHERE lane_slug = ? ORDER BY priority DESC, created_at ASC, id ASC",
			toLaneTask,
			laneSlug,
		);
	}

	listClaimedLaneTasks(laneSlug?: string): LaneTaskInfo[] {
		const rows = (
			laneSlug
				? this.stmt(
						"SELECT * FROM lane_tasks WHERE lane_slug = ? AND status = 'claimed'",
					).all(laneSlug)
				: this.stmt("SELECT * FROM lane_tasks WHERE status = 'claimed'").all()
		) as Row[];
		return rows.map(toLaneTask);
	}

	reclaimTasksForOwner(
		ownerId: string,
		now: number,
		reason = "owner disconnected",
	): Array<{
		id: string;
		laneSlug: string;
		title: string;
		ownerName: string | null;
		status: LaneTaskStatus;
	}> {
		if (this.closed) return [];
		const out: Array<{
			id: string;
			laneSlug: string;
			title: string;
			ownerName: string | null;
			status: LaneTaskStatus;
		}> = [];
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const rows = this.stmt(
				`SELECT id, lane_slug, title, owner_name, attempts, max_attempts FROM lane_tasks
				 WHERE status = 'claimed' AND owner_id = ?`,
			).all(ownerId) as Row[];
			for (const r of rows) {
				const id = String(r.id);
				const laneSlug = String(r.lane_slug);
				const title = String(r.title);
				const ownerName = r.owner_name == null ? null : String(r.owner_name);
				const attempts = Number(r.attempts);
				const maxAttempts = Number(r.max_attempts);
				const note = `reclaimed: ${ownerName ?? ownerId} ${reason}`;
				if (attempts < maxAttempts) {
					this.stmt(
						`UPDATE lane_tasks
						 SET status = 'pending', owner_id = NULL, owner_name = NULL, lease_until = NULL,
						     error = ?, updated_at = ?
						 WHERE id = ? AND status = 'claimed'`,
					).run(note, now, id);
					out.push({ id, laneSlug, title, ownerName, status: "pending" });
				} else {
					this.stmt(
						`UPDATE lane_tasks
						 SET status = 'failed', owner_id = NULL, owner_name = NULL, lease_until = NULL,
						     error = ?, updated_at = ?
						 WHERE id = ? AND status = 'claimed'`,
					).run(note, now, id);
					out.push({ id, laneSlug, title, ownerName, status: "failed" });
				}
				this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
					now,
					laneSlug,
				);
			}
			this.db.exec("COMMIT");
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
		return out;
	}

	reclaimExpiredLaneTasks(
		now: number,
		laneSlug?: string,
	): { requeued: string[]; failed: string[] } {
		const requeued: string[] = [];
		const failed: string[] = [];
		this.transaction(() => {
			const rows = this.all(
				`SELECT id, lane_slug, attempts, max_attempts FROM lane_tasks
				 WHERE ${laneSlug ? "lane_slug = ? AND " : ""}status = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?`,
				...(laneSlug ? [laneSlug] : []),
				now,
			);
			for (const r of rows) {
				const id = String(r.id);
				const requeue = Number(r.attempts) < Number(r.max_attempts);
				this.run(
					`UPDATE lane_tasks
					 SET status = ?, owner_id = NULL, owner_name = NULL, lease_until = NULL,
					     error = ${requeue ? "error" : "COALESCE(error, 'lease expired after max attempts')"}, updated_at = ?
					 WHERE id = ? AND status = 'claimed'`,
					requeue ? "pending" : "failed",
					now,
					id,
				);
				(requeue ? requeued : failed).push(id);
				this.touchLane(String(r.lane_slug), now);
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
				).map((r) => String(r.id)),
			);
			const pending = this.all(
				"SELECT * FROM lane_tasks WHERE lane_slug = ? AND status = 'pending' ORDER BY priority DESC, created_at ASC, id ASC",
				input.laneSlug,
			);
			const ready = pending.find((r) =>
				jsonArr(r.deps).every((d) => doneIds.has(d)),
			);
			if (!ready) return null;
			const id = String(ready.id);
			const claimed = this.changes(
				`UPDATE lane_tasks
				 SET status = 'claimed', owner_id = ?, owner_name = ?, lease_until = ?,
				     attempts = attempts + 1, updated_at = ?
				 WHERE id = ? AND status = 'pending'`,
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

	heartbeatLaneTask(
		id: string,
		leaseUntil: number,
		now: number,
	): LaneTaskInfo | null {
		return this.changes(
			"UPDATE lane_tasks SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'claimed'",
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

	completeLaneTask(
		id: string,
		result: string | null,
		now: number,
	): LaneTaskInfo | null {
		return this.updateLaneTask(id, now, () =>
			this.changes(
				`UPDATE lane_tasks
				 SET status = 'done', lease_until = NULL, result = ?, error = NULL, updated_at = ?
				 WHERE id = ? AND status IN ('claimed', 'pending')`,
				result,
				now,
				id,
			),
		);
	}

	failLaneTask(
		id: string,
		error: string | null,
		now: number,
	): LaneTaskInfo | null {
		return this.updateLaneTask(id, now, (t) => {
			const next: LaneTaskStatus =
				t.attempts < t.maxAttempts ? "pending" : "failed";
			return this.changes(
				`UPDATE lane_tasks
				 SET status = ?, owner_id = ?, owner_name = ?, lease_until = NULL, error = ?, updated_at = ?
				 WHERE id = ? AND status IN ('claimed', 'pending')`,
				next,
				next === "pending" ? null : t.ownerId,
				next === "pending" ? null : t.ownerName,
				error,
				now,
				id,
			);
		});
	}

	requeueLaneTask(id: string, now: number): LaneTaskInfo | null {
		return this.updateLaneTask(id, now, () => {
			this.run(
				`UPDATE lane_tasks
				 SET status = 'pending', owner_id = NULL, owner_name = NULL, lease_until = NULL,
				     attempts = 0, error = NULL, updated_at = ?
				 WHERE id = ?`,
				now,
				id,
			);
			return true;
		});
	}

	cancelLaneTask(id: string, now: number): LaneTaskInfo | null {
		return this.updateLaneTask(id, now, () =>
			this.changes(
				"UPDATE lane_tasks SET status = 'cancelled', lease_until = NULL, updated_at = ? WHERE id = ? AND status != 'done'",
				now,
				id,
			),
		);
	}

	// Schedules & Heartbeats

	createSchedule(
		input: Pick<
			ScheduleInfo,
			| "id"
			| "name"
			| "kind"
			| "expr"
			| "intervalSec"
			| "target"
			| "prompt"
			| "skipIfBusy"
			| "nextRunAt"
			| "createdBy"
		> & { now: number },
	): ScheduleInfo {
		this.run(
			`INSERT INTO schedules
			 (id, name, kind, expr, interval_sec, target, prompt, skip_if_busy, status, next_run_at, last_run_at, last_status, last_error, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, NULL, ?, ?, ?)`,
			input.id,
			input.name,
			input.kind,
			input.expr,
			input.intervalSec,
			input.target,
			input.prompt,
			input.skipIfBusy ? 1 : 0,
			input.nextRunAt,
			input.createdBy,
			input.now,
			input.now,
		);
		return this.getSchedule(input.id)!;
	}

	getSchedule(id: string): ScheduleInfo | null {
		return this.mapOne(
			"SELECT * FROM schedules WHERE id = ? LIMIT 1",
			toSchedule,
			id,
		);
	}

	listSchedules(): ScheduleInfo[] {
		return this.mapAll(
			"SELECT * FROM schedules ORDER BY created_at DESC, id ASC",
			toSchedule,
		);
	}

	listDueSchedules(now: number): ScheduleInfo[] {
		return this.mapAll(
			"SELECT * FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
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
		const existing = this.getSchedule(id);
		if (!existing) return null;
		this.run(
			`UPDATE schedules SET
			 name = ?, expr = ?, interval_sec = ?, target = ?, prompt = ?,
			 skip_if_busy = ?, status = ?, next_run_at = ?, last_run_at = ?,
			 last_status = ?, last_error = ?, updated_at = ?
			 WHERE id = ?`,
			patchVal(patch.name, existing.name),
			patchVal(patch.expr, existing.expr),
			patchVal(patch.intervalSec, existing.intervalSec),
			patchVal(patch.target, existing.target),
			patchVal(patch.prompt, existing.prompt),
			patchVal(patch.skipIfBusy, existing.skipIfBusy) ? 1 : 0,
			patchVal(patch.status, existing.status),
			patchVal(patch.nextRunAt, existing.nextRunAt),
			patchVal(patch.lastRunAt, existing.lastRunAt),
			patchVal(patch.lastStatus, existing.lastStatus),
			patchVal(patch.lastError, existing.lastError),
			now,
			id,
		);
		return this.getSchedule(id);
	}

	deleteSchedule(id: string): boolean {
		return this.changes("DELETE FROM schedules WHERE id = ?", id);
	}

	recordScheduleRun(input: ScheduleRunInfo): ScheduleRunInfo {
		this.run(
			"INSERT INTO schedule_runs (id, schedule_id, started_at, finished_at, status, detail) VALUES (?, ?, ?, ?, ?, ?)",
			input.id,
			input.scheduleId,
			input.startedAt,
			input.finishedAt,
			input.status,
			input.detail,
		);
		return { ...input };
	}

	listScheduleRuns(scheduleId: string, limit = 25): ScheduleRunInfo[] {
		return this.all(
			"SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?",
			scheduleId,
			limit,
		).map((r) => ({
			id: String(r.id),
			scheduleId: String(r.schedule_id),
			startedAt: Number(r.started_at),
			finishedAt: optNum(r.finished_at),
			status: String(r.status) as ScheduleRunStatus,
			detail: optStr(r.detail),
		}));
	}

	// Durable Workflows

	recordWorkflowRun(input: WorkflowRunInfo): WorkflowRunInfo {
		this.run(
			`INSERT INTO workflow_runs (id, name, args, status, exit_code, stdout, stderr, started_at, finished_at, triggered_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			input.id,
			input.name,
			JSON.stringify(input.args),
			input.status,
			input.exitCode,
			input.stdout,
			input.stderr,
			input.startedAt,
			input.finishedAt,
			input.triggeredBy,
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
		const parsed = this.mapOne(
			"SELECT * FROM workflow_runs WHERE id = ? LIMIT 1",
			toWorkflowRun,
			id,
		);
		if (!parsed) return null;
		this.run(
			"UPDATE workflow_runs SET status = ?, exit_code = ?, stdout = ?, stderr = ?, finished_at = ? WHERE id = ?",
			patchVal(patch.status, parsed.status),
			patchVal(patch.exitCode, parsed.exitCode),
			patchVal(patch.stdout, parsed.stdout),
			patchVal(patch.stderr, parsed.stderr),
			patchVal(patch.finishedAt, parsed.finishedAt),
			id,
		);
		return this.mapOne(
			"SELECT * FROM workflow_runs WHERE id = ? LIMIT 1",
			toWorkflowRun,
			id,
		);
	}

	listWorkflowRuns(name?: string, limit = 25): WorkflowRunInfo[] {
		return this.mapAll(
			`SELECT * FROM workflow_runs${name ? " WHERE name = ?" : ""} ORDER BY started_at DESC LIMIT ?`,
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
		this.run(
			`INSERT INTO hitl_requests (id, message_id, agent_id, agent_name, kind, title, body, payload_json, status, answer_json, created_at, answered_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
			input.id,
			input.messageId,
			input.agentId,
			input.agentName,
			input.kind,
			input.title,
			input.body,
			JSON.stringify(input.payload),
			input.createdAt,
		);
		return this.getHitlRequest(input.id)!;
	}

	getHitlRequest(id: string): HitlRequestInfo | null {
		return this.mapOne(
			"SELECT * FROM hitl_requests WHERE id = ? LIMIT 1",
			toHitlRequest,
			id,
		);
	}

	getHitlByMessage(messageId: string): HitlRequestInfo | null {
		return this.mapOne(
			"SELECT * FROM hitl_requests WHERE message_id = ? LIMIT 1",
			toHitlRequest,
			messageId,
		);
	}

	listHitlRequests(
		opts: { status?: HitlStatus; agentId?: string; limit?: number } = {},
	): HitlRequestInfo[] {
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
		const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
		const lim = Math.min(Math.max(opts.limit ?? 100, 1), 500);
		return this.mapAll(
			`SELECT * FROM hitl_requests ${where} ORDER BY created_at DESC LIMIT ?`,
			toHitlRequest,
			...params,
			lim,
		);
	}

	latestPendingHitlForAgent(agentId: string): HitlRequestInfo | null {
		return this.mapOne(
			"SELECT * FROM hitl_requests WHERE agent_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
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
			!this.changes(
				"UPDATE hitl_requests SET status = ?, answer_json = ?, answered_at = ? WHERE id = ? AND status = 'pending'",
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

	listCommandRules(): CommandRule[] {
		return this.mapAll(
			"SELECT * FROM command_rules ORDER BY created_at ASC, id ASC",
			toCommandRule,
		);
	}

	upsertCommandRule(rule: CommandRule): CommandRule {
		this.writes++;
		this.run(
			`INSERT INTO command_rules (id, pattern, match_type, action, reason, enabled, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   pattern = excluded.pattern, match_type = excluded.match_type, action = excluded.action,
			   reason = excluded.reason, enabled = excluded.enabled, updated_at = excluded.updated_at`,
			rule.id,
			rule.pattern,
			rule.match,
			rule.action,
			rule.reason,
			rule.enabled ? 1 : 0,
			rule.createdAt,
			rule.updatedAt,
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

	deleteCommandRule(id: string): boolean {
		this.writes++;
		return this.changes("DELETE FROM command_rules WHERE id = ?", id);
	}
}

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

function toRoom(r: Row): StoredRoom {
	return {
		slug: String(r.slug),
		title: String(r.title),
		goal: optStr(r.goal),
		kind: oneOf(r.kind, ["swarm", "committee"], "room"),
		createdBy: String(r.created_by),
		createdByName: String(r.created_by_name),
		archived: bool(r.archived),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}

function toRoomMember(r: Row): RoomMemberInfo {
	return {
		roomSlug: String(r.room_slug),
		memberId: String(r.member_id),
		memberName: String(r.member_name),
		role: oneOf(
			r.role,
			["coordinator", "worker", "verifier", "monitor", "operator"],
			"member",
		),
		joinedAt: Number(r.joined_at),
		lastReadSeq: Number(r.last_read_seq),
	};
}

function toRoomMessage(r: Row): RoomMessageInfo {
	return {
		id: String(r.id),
		roomSlug: String(r.room_slug),
		seq: Number(r.seq),
		fromId: String(r.from_id),
		fromName: String(r.from_name),
		fromHarness: optStr(r.from_harness),
		fromKind: oneOf(r.from_kind, ["operator", "system"], "agent"),
		body: String(r.body),
		mentions: jsonArr(r.mentions_json),
		replyTo: optStr(r.reply_to),
		pinned: bool(r.pinned),
		createdAt: Number(r.created_at),
	};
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

function toCheckpoint(r: Row): StoredCheckpoint {
	return {
		id: String(r.id),
		agentId: String(r.agent_id),
		agentName: String(r.agent_name),
		cwd: String(r.cwd),
		repoRoot: String(r.repo_root),
		...defined({
			turnId: optStr(r.turn_id) ?? undefined,
			eventId: optStr(r.event_id) ?? undefined,
			label: optStr(r.label) ?? undefined,
			headSha: optStr(r.head_sha) ?? undefined,
		}),
		ref: String(r.ref),
		commitSha: String(r.commit_sha),
		treeSha: String(r.tree_sha),
		filesChanged: Number(r.files_changed),
		createdAt: Number(r.created_at),
	};
}

function toAttribution(r: Row) {
	const sha = String(r.sha);
	return {
		sha,
		shortSha: sha.slice(0, 8),
		repoRoot: String(r.repo_root),
		agentId: String(r.agent_id),
		agentName: String(r.agent_name),
		harness: String(r.harness),
		machine: String(r.machine),
		...defined({
			branch: optStr(r.branch) ?? undefined,
			turnId: optStr(r.turn_id) ?? undefined,
			eventId: optStr(r.event_id) ?? undefined,
			summary: optStr(r.summary) ?? undefined,
		}),
		recordedAt: Number(r.recorded_at),
	};
}

function toProfile(r: Row): AgentProfile {
	return {
		id: String(r.id),
		name: String(r.name),
		harness: optStr(r.harness),
		model: optStr(r.model),
		effort: optStr(r.effort),
		mode: optStr(r.mode),
		worktree: bool(r.worktree),
		copyEnv: bool(r.copy_env),
		tags: jsonArr(r.tags),
		promptPrefix: optStr(r.prompt_prefix),
		setupCmd: optStr(r.setup_cmd),
		updatedAt: Number(r.updated_at),
	};
}

/** One message waiting for a peer machine. */
export interface OutboxEntry {
	peer: string;
	messageId: string;
	targetIds: string[];
	attempts: number;
	nextAttemptAt: number;
	lastError: string | null;
	createdAt: number;
	expiresAt: number;
	/** The sender frame (JSON) the message goes out with. */
	sender: string | null;
}

function toOutbox(r: Row): OutboxEntry {
	return {
		peer: String(r.peer_machine),
		messageId: String(r.message_id),
		targetIds: jsonArr(r.target_ids),
		attempts: Number(r.attempts),
		nextAttemptAt: Number(r.next_attempt_at),
		lastError: optStr(r.last_error),
		createdAt: Number(r.created_at),
		expiresAt: Number(r.expires_at),
		sender: optStr(r.sender),
	};
}

/** A pool peer as last seen. */
export interface PeerRecord {
	machineId: string;
	name: string;
	node: string | null;
	dnsName: string | null;
	allowed: boolean;
	pulsarVersion: string | null;
	fedProtocol: [number, number] | null;
	lastSeen: number;
	/** The port its app serves on, bound at first link. */
	port?: number | null;
}

/** A copy a peer delivered here, whose receipts go back as they change. */
export interface TrackedCopy {
	messageId: string;
	machineId: string;
	targets: string[];
	sig: string;
	until: number;
}

/** One pool membership entry: a tailnet node (by stable id) allowed or denied. */
export interface PoolMemberRow {
	nodeId: string;
	/** Its name when added (display only; matching is by `nodeId`). */
	name: string;
	/** The login it had when added (`tagged-devices` for tagged nodes); it must still match. */
	login: string | null;
	verdict: "allow" | "deny";
	at: number;
}

function toLaneSummary(r: Row, counts: LaneSummary["counts"]): LaneSummary {
	return {
		slug: String(r.slug),
		title: String(r.title),
		goal: optStr(r.goal),
		roomSlug: optStr(r.room_slug),
		createdBy: optStr(r.created_by),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
		archivedAt: optNum(r.archived_at),
		counts,
	};
}

function toLaneTask(r: Row): LaneTaskInfo {
	return {
		id: String(r.id),
		laneSlug: String(r.lane_slug),
		title: String(r.title),
		description: optStr(r.description),
		status: oneOf(
			r.status,
			["claimed", "done", "failed", "cancelled"],
			"pending",
		),
		priority: Number(r.priority ?? 0),
		deps: jsonArr(r.deps),
		files: jsonArr(r.files),
		ownerId: optStr(r.owner_id),
		ownerName: optStr(r.owner_name),
		leaseUntil: optNum(r.lease_until),
		attempts: Number(r.attempts ?? 0),
		maxAttempts: Number(r.max_attempts ?? 3),
		result: optStr(r.result),
		error: optStr(r.error),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}

function toSchedule(r: Row): ScheduleInfo {
	return {
		id: String(r.id),
		name: String(r.name),
		kind: oneOf(r.kind, ["heartbeat"], "cron"),
		expr: optStr(r.expr),
		intervalSec: optNum(r.interval_sec),
		target: String(r.target),
		prompt: String(r.prompt),
		skipIfBusy: bool(r.skip_if_busy, 1),
		status: oneOf(r.status, ["paused"], "active"),
		nextRunAt: optNum(r.next_run_at),
		lastRunAt: optNum(r.last_run_at),
		lastStatus: oneOf(
			r.last_status,
			["ok", "skipped", "error"] as const,
			null as ScheduleRunStatus | null,
		),
		lastError: optStr(r.last_error),
		createdBy: optStr(r.created_by),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}

function toWorkflowRun(r: Row): WorkflowRunInfo {
	const parsed = safeJsonParse<unknown>(r.args);
	const args =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	return {
		id: String(r.id),
		name: String(r.name),
		args,
		status: oneOf(r.status, ["ok", "error", "timeout"], "running"),
		exitCode: optNum(r.exit_code),
		stdout: String(r.stdout ?? ""),
		stderr: String(r.stderr ?? ""),
		startedAt: Number(r.started_at),
		finishedAt: optNum(r.finished_at),
		triggeredBy: optStr(r.triggered_by),
	};
}

function toHitlRequest(r: Row): HitlRequestInfo {
	return {
		id: String(r.id),
		messageId: String(r.message_id),
		agentId: String(r.agent_id),
		agentName: String(r.agent_name),
		kind: oneOf(r.kind, ["visual", "secret"], "choices"),
		title: optStr(r.title),
		body: String(r.body),
		payload: JSON.parse(String(r.payload_json)) as HitlPayload,
		status: oneOf(r.status, ["answered", "dismissed", "expired"], "pending"),
		answer: jsonParse<HitlAnswer>(r.answer_json),
		createdAt: Number(r.created_at),
		answeredAt: optNum(r.answered_at),
	};
}

function toCommandRule(r: Row): CommandRule {
	return {
		id: String(r.id),
		pattern: String(r.pattern),
		match: oneOf(r.match_type, ["regex", "contains"], "prefix"),
		action: oneOf(r.action, ["deny", "allow"], "confirm"),
		reason: optStr(r.reason),
		enabled: bool(r.enabled, 1),
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}
