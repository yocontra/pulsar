import { createHash, randomUUID } from "node:crypto";
import { chmod } from "node:fs/promises";
import type {
	DatabaseSync as DatabaseSyncType,
	SQLInputValue,
	StatementSync,
} from "node:sqlite";
import { attachedUploadId, splitAttached } from "./attached-text.ts";
import type {
	AgentControlPolicy,
	AgentLineage,
	AgentProfile,
	CommandRule,
	HitlAnswer,
	HitlPayload,
	HitlRequestInfo,
	HitlStatus,
	InboxEntryState,
	LaneBlockedKind,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskStatus,
	MessageBlockInfo,
	MessageProvenance,
	ProjectPrefs,
	RoomKind,
	RoomMemberInfo,
	RoomMessageInfo,
	ScheduleInfo,
	ScheduleRunInfo,
	WatcherFilter,
	WatcherInfo,
	WatcherRunInfo,
	WatcherRunStatus,
	WatcherStatus,
	WorkflowRunInfo,
} from "./http/wire.ts";
import { daemonLog } from "./log.ts";
import { ACP_STEER_OWNED, PI_STEER_OWNED } from "./receipt-label.ts";
import { type ReceiptEvent, receiptTransition } from "./receipt-state.ts";
import { type LaneTaskEvent, laneTransition } from "./service/lane-state.ts";
import { loadSqlite } from "./sqlite.ts";
import type { AcpMediaRef } from "./transcripts/acp-images.ts";
import {
	type Agent,
	FINAL_STATES,
	type Message,
	type ProviderDelivery,
	RECEIPT_STATES,
	type Receipt,
	type ReceiptState,
} from "./types.ts";
import { retainedImageRefs, type UploadedImage } from "./upload-images.ts";
import { safeJsonParse } from "./util.ts";

const { DatabaseSync } = loadSqlite();

const PRAGMAS = `PRAGMA busy_timeout = 2000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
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

export interface OutgoingPreview extends AcpMediaRef {
	upload: string;
	name: string;
	pathDigest: string;
}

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

export const MIGRATIONS: MigrationStep[] = [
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
	ensureSql(
		`CREATE INDEX IF NOT EXISTS receipts_queued ON receipts(agent_id) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to);`,
	),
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
	ensureCols("approvals", ["kind", "prompt", "answer", "source"]),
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
	ensureSql(`CREATE TABLE IF NOT EXISTS search_docs (
	id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, event_id TEXT NOT NULL, ts INTEGER NOT NULL,
	role TEXT NOT NULL, sender TEXT, text TEXT NOT NULL, cursor TEXT, UNIQUE (agent_id, event_id)
);
CREATE INDEX IF NOT EXISTS search_docs_ts ON search_docs(ts);
CREATE TABLE IF NOT EXISTS search_state (
	agent_id TEXT PRIMARY KEY, path TEXT, top INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);`),
	ensureCols("approvals", ["decided_on"]),
	ensureSql(
		"CREATE TABLE IF NOT EXISTS session_history (id TEXT PRIMARY KEY, binding TEXT NOT NULL)",
	),
	ensureSql(`CREATE TABLE IF NOT EXISTS usage_native_responses (
	session TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL,
	input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
	PRIMARY KEY(session,response)
);
CREATE INDEX IF NOT EXISTS usage_native_owner ON usage_native_responses(response,at,session);`),
	ensureSql(
		"CREATE TABLE IF NOT EXISTS usage_claude_adjusted (key INTEGER PRIMARY KEY, at INTEGER NOT NULL)",
	),
	ensure((db) => {
		ensureCol(db, "messages", "image_refs", "TEXT");
		db.exec(
			"CREATE TABLE IF NOT EXISTS uploaded_images (id TEXT PRIMARY KEY, login TEXT NOT NULL, agent TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL)",
		);
	}),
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
	ensureCols("usage_hourly", [
		["cache_write_unspecified", "INTEGER NOT NULL DEFAULT 0"],
	]),
	ensureCols("usage_hourly", [
		["input_unspecified", "INTEGER NOT NULL DEFAULT 0"],
	]),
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
	ensureCols("search_state", [["poll", "TEXT"]]),
	ensureCols(
		"receipts",
		[
			["provider_thread", "TEXT"],
			["provider_input", "TEXT"],
			["provider_check_at", "INTEGER"],
		],
		"CREATE INDEX IF NOT EXISTS receipt_provider_checks ON receipts(provider_check_at) WHERE provider_check_at IS NOT NULL AND state IN ('sent','unknown');",
	),
	`UPDATE receipts SET state = 'unknown', due_at = NULL WHERE state IN ('nacked','failed','refused') AND (
	  detail LIKE 'Delivery unknown:%'
	  OR detail LIKE 'Dirac did not confirm the whisper. Delivery is unknown.%'
	  OR detail = 'Pi could no longer confirm the message; delivery is unknown'
	);`,
	ensureCols("push_subscriptions", [
		["command_approvals", "INTEGER NOT NULL DEFAULT 0"],
	]),
	ensure((db) => {
		if (hasColumn(db, "receipts", "queued_action")) return;
		db.exec(`ALTER TABLE receipts ADD COLUMN queued_action TEXT NOT NULL DEFAULT 'wait';
			UPDATE receipts SET queued_action='retry'
			WHERE state='queued' AND attempt>1 AND (
				detail LIKE 'push failed%' OR detail LIKE 'declined for now%' OR detail LIKE 'redelivering after%'
			);`);
	}),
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
	`CREATE TABLE IF NOT EXISTS session_sharing (
		session TEXT PRIMARY KEY, operator TEXT NOT NULL, shared INTEGER NOT NULL,
		revision INTEGER NOT NULL
	);`,
	ensureCols("receipts", [["ordered_done", "INTEGER NOT NULL DEFAULT 0"]]),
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
	ensureSql(`CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_id, created_at);`),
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
	ensureSql(`DELETE FROM room_members WHERE room_slug NOT IN (SELECT slug FROM rooms);
DELETE FROM room_messages WHERE room_slug NOT IN (SELECT slug FROM rooms);
DELETE FROM lane_tasks WHERE lane_slug NOT IN (SELECT slug FROM lanes);
DELETE FROM schedule_runs WHERE schedule_id NOT IN (SELECT id FROM schedules);`),
	ensure((db) => {
		addCols(db, "push_subscriptions", [
			"policy",
			["last_attempt", "INTEGER"],
			["batch_start", "INTEGER"],
			["zone_known", "INTEGER NOT NULL DEFAULT 0"],
		]);
		db.exec(`CREATE TABLE IF NOT EXISTS operator_push_queue (
		endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
		item TEXT NOT NULL, category TEXT NOT NULL, agent TEXT, payload TEXT,
		queued INTEGER NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY(endpoint, item))`);
	}),
	`DELETE FROM operator_push_queue WHERE category IN ('terminal', 'finished');
UPDATE push_subscriptions
SET policy = json_remove(
	CASE
		WHEN json_extract(policy, '$.minutes') = 1 THEN json_set(policy, '$.minutes', 3)
		ELSE policy
	END,
	'$.categories.terminal',
	'$.categories.finished'
)
WHERE policy IS NOT NULL AND json_valid(policy);`,
	ensure((db) => {
		addCols(db, "lane_tasks", [
			["claim_epoch", "INTEGER NOT NULL DEFAULT 0"],
			"claim_token_hash",
			["labels", "TEXT NOT NULL DEFAULT '{}'"],
			"created_by",
			"blocked_kind",
			"blocked_reason",
			"hitl_id",
			"room_thread_id",
		]);
		addCols(db, "messages", [
			"idempotency_key",
			"blocks_json",
			"provenance_json",
			["labels_json", "TEXT NOT NULL DEFAULT '{}'"],
		]);
		addCols(db, "room_messages", [
			"idempotency_key",
			"blocks_json",
			"provenance_json",
			["labels_json", "TEXT NOT NULL DEFAULT '{}'"],
		]);
		addCols(db, "session_sharing", [
			["default_role", "TEXT NOT NULL DEFAULT 'editor'"],
		]);
		db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS messages_idempotency
			ON messages(from_id, to_spec, idempotency_key)
			WHERE idempotency_key IS NOT NULL;
		CREATE UNIQUE INDEX IF NOT EXISTS room_messages_idempotency
			ON room_messages(room_slug, from_id, idempotency_key)
			WHERE idempotency_key IS NOT NULL;
		CREATE TABLE IF NOT EXISTS message_schemas (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL,
			description TEXT, schema_json TEXT NOT NULL, built_in INTEGER NOT NULL DEFAULT 0,
			created_by TEXT, created_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS watchers (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, event_filter TEXT NOT NULL,
			target TEXT NOT NULL, prompt TEXT NOT NULL, cooldown_sec INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'active', last_fired_at INTEGER, last_status TEXT,
			last_error TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS watchers_status ON watchers(status);
		CREATE TABLE IF NOT EXISTS watcher_runs (
			id TEXT PRIMARY KEY,
			watcher_id TEXT NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
			thread_key TEXT NOT NULL, event_key TEXT NOT NULL,
			attempts INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, detail TEXT,
			started_at INTEGER NOT NULL, finished_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS watcher_runs_watcher ON watcher_runs(watcher_id, started_at DESC);
		CREATE TABLE IF NOT EXISTS inbox_state (
			actor_id TEXT NOT NULL, target_key TEXT NOT NULL,
			following INTEGER, unread_from TEXT, snoozed_until INTEGER,
			updated_at INTEGER NOT NULL, PRIMARY KEY(actor_id, target_key)
		);
		CREATE TABLE IF NOT EXISTS session_sharing_grants (
			session TEXT NOT NULL, principal TEXT NOT NULL, role TEXT NOT NULL,
			expires_at INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
			PRIMARY KEY(session, principal)
		);
		CREATE TABLE IF NOT EXISTS session_share_links (
			id TEXT PRIMARY KEY, session TEXT NOT NULL, role TEXT NOT NULL,
			token_hash TEXT NOT NULL, expires_at INTEGER, max_uses INTEGER,
			uses INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL,
			created_at INTEGER NOT NULL, revoked_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS session_share_links_session ON session_share_links(session);
		CREATE TABLE IF NOT EXISTS session_elevations (
			id TEXT PRIMARY KEY, session TEXT NOT NULL, agent_id TEXT NOT NULL,
			capability TEXT NOT NULL, hitl_id TEXT, approved_by TEXT,
			expires_at INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS session_elevations_session ON session_elevations(session);
		CREATE TABLE IF NOT EXISTS session_chat (
			id TEXT PRIMARY KEY, session TEXT NOT NULL, author_login TEXT NOT NULL,
			author_name TEXT NOT NULL, body TEXT NOT NULL,
			heard_by_agent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS session_chat_session ON session_chat(session, created_at ASC);
		CREATE TABLE IF NOT EXISTS user_preferences (
			principal TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
			updated_at INTEGER NOT NULL, PRIMARY KEY(principal, key)
		);`);
	}),
	ensureCols("messages", [["sent_as", "TEXT"]]),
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

const READERS: Record<string, (v: unknown) => unknown> = {
	str,
	optStr,
	num,
	num0: (v) => num(v ?? 0),
	num3: (v) => num(v ?? 3),
	optNum,
	bool: (v) => bool(v),
	bool1: (v) => bool(v, 1),
	arr: jsonArr,
	json: jsonParse,
	jsonReq: (v) => JSON.parse(str(v)),
};

function readRow<T>(spec: string, r: Row, extra?: Record<string, unknown>): T {
	const out: Record<string, unknown> = {};
	for (const { key, col, kind } of parseSpec(spec)) {
		const v = r[col];
		if (kind === "optU") {
			if (v != null) out[key] = str(v);
		} else if (kind.startsWith("enum(")) {
			const [opts, fb] = kind.slice(5, -1).split("|");
			out[key] = oneOf(v, opts!.split(","), fb === "" ? null : fb!);
		} else out[key] = READERS[kind]!(v);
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
		if (kind === "json" || kind === "arr" || kind === "jsonReq")
			return v != null ? JSON.stringify(v) : null;
		if (kind === "bool" || kind === "bool1") return v ? 1 : 0;
		return (v ?? null) as SqlParam;
	});

const toMessage = (r: Row): Message => ({
	id: str(r.id),
	threadId: str(r.thread_id),
	fromId: str(r.from_id),
	fromName: str(r.from_name),
	to: str(r.to_spec),
	body: str(r.body),
	...(typeof r.image_refs === "string" && {
		imageRefs: jsonArr(r.image_refs),
	}),
	...(r.payload_json
		? { payload: jsonParse<HitlPayload>(r.payload_json)! }
		: {}),
	priority: r.priority as Message["priority"],
	replyTo: optStr(r.reply_to),
	expectReply: bool(r.expect_reply),
	createdAt: num(r.created_at),
	...(num(r.tracked) > 0 ? { tracked: num(r.tracked) as 1 | 2 } : {}),
});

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

type SentText = Pick<Message, "body" | "priority">;
/** A hash, because a plugin can remove a secret from the text. */
const sentHash = (id: string, body: string) =>
	createHash("sha256").update(`${id}\0${body}`).digest("hex");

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
/** SQL guards made from the receipt transition, so that the two cannot differ. */
const sqlList = (values: string[]) =>
	`(${values.map((v) => `'${v}'`).join(",")})`;
const receiptFrom = (type: Exclude<ReceiptEvent["type"], "report">) =>
	`state IN ${sqlList(RECEIPT_STATES.filter((s) => receiptTransition(s, { type })))}`;
const reportPairs = (attempt: "same" | "later", newer: boolean) =>
	sqlList(
		RECEIPT_STATES.flatMap((from) =>
			RECEIPT_STATES.filter((to) =>
				receiptTransition(from, { type: "report", to, attempt, newer }),
			).map((to) => `${from}>${to}`),
		),
	);
const RECEIPT_ATTEMPT = "COALESCE(?8, receipts.attempt)";
const REPORT_ALLOWED = `CASE
	WHEN ${RECEIPT_ATTEMPT} > receipts.attempt THEN receipts.state || '>' || excluded.state IN ${reportPairs("later", false)}
	WHEN ${RECEIPT_ATTEMPT} < receipts.attempt THEN 0
	WHEN excluded.updated_at >= receipts.updated_at THEN receipts.state || '>' || excluded.state IN ${reportPairs("same", true)}
	ELSE receipts.state || '>' || excluded.state IN ${reportPairs("same", false)} END`;
const FROM = {
	inboxRead: receiptFrom("inbox_read"),
	reply: receiptFrom("reply"),
	withdraw: receiptFrom("withdraw"),
	transcript: receiptFrom("transcript_confirmed"),
	reserve: receiptFrom("provider_reserved"),
	release: receiptFrom("provider_released"),
	provider: receiptFrom("provider_confirmed"),
	restart: receiptFrom("daemon_restarted"),
};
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

function toWorkflowRun(r: Row): WorkflowRunInfo {
	const p = safeJsonParse<unknown>(r.args);
	return {
		id: str(r.id),
		name: str(r.name),
		args:
			p && typeof p === "object" && !Array.isArray(p)
				? (p as Record<string, unknown>)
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

const CLAIM_CLEAR =
	"owner_id=NULL,owner_name=NULL,lease_until=NULL,claim_token_hash=NULL";

function parseJsonObject(v: unknown): Record<string, string> | null {
	const parsed = safeJsonParse<unknown>(v);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const out: Record<string, string> = {};
	for (const [k, val] of Object.entries(parsed as Record<string, unknown>)) {
		if (typeof val === "string") out[k] = val;
	}
	return out;
}

function toRoomMessage(r: Row): RoomMessageInfo {
	const msg = readRow<RoomMessageInfo>(
		"id roomSlug seq:num fromId fromName fromHarness:optStr fromKind:enum(operator,system|agent) body mentions=mentions_json:arr replyTo:optStr pinned:bool createdAt:num",
		r,
	);
	const idem = optStr(r.idempotency_key);
	if (idem !== null) msg.idempotencyKey = idem;
	const blocks = safeJsonParse<MessageBlockInfo[]>(r.blocks_json);
	if (Array.isArray(blocks) && blocks.length > 0) msg.blocks = blocks;
	const prov = safeJsonParse<MessageProvenance>(r.provenance_json);
	if (prov && typeof prov === "object") msg.provenance = prov;
	const labels = parseJsonObject(r.labels_json);
	if (labels && Object.keys(labels).length > 0) msg.labels = labels;
	return msg;
}

function toLaneTask(r: Row): LaneTaskInfo {
	const t = readRow<LaneTaskInfo>(
		"id laneSlug title description:optStr status:enum(claimed,blocked,done,failed,cancelled|pending) priority:num0 deps:arr files:arr ownerId:optStr ownerName:optStr leaseUntil:optNum attempts:num0 maxAttempts:num3 result:optStr error:optStr createdAt:num updatedAt:num",
		r,
	);
	t.claimEpoch = num(r.claim_epoch ?? 0);
	const labels = parseJsonObject(r.labels);
	if (labels && Object.keys(labels).length > 0) t.labels = labels;
	const createdBy = optStr(r.created_by);
	if (createdBy !== null) t.createdBy = createdBy;
	const blockedKind = optStr(r.blocked_kind);
	if (blockedKind !== null) t.blockedKind = blockedKind as LaneBlockedKind;
	const blockedReason = optStr(r.blocked_reason);
	if (blockedReason !== null) t.blockedReason = blockedReason;
	const hitlId = optStr(r.hitl_id);
	if (hitlId !== null) t.hitlId = hitlId;
	const roomThreadId = optStr(r.room_thread_id);
	if (roomThreadId !== null) t.roomThreadId = roomThreadId;
	return t;
}

function toWatcher(r: Row): WatcherInfo {
	const parsed = safeJsonParse<WatcherFilter>(r.event_filter);
	return {
		id: str(r.id),
		name: str(r.name),
		filter:
			parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? parsed
				: {},
		target: str(r.target),
		prompt: str(r.prompt),
		cooldownSec: num(r.cooldown_sec ?? 0),
		status: oneOf(r.status, ["paused"], "active") as WatcherStatus,
		lastFiredAt: optNum(r.last_fired_at),
		lastStatus: oneOf(
			r.last_status,
			["ok", "skipped", "error", "failed"],
			null,
		) as WatcherRunStatus | null,
		lastError: optStr(r.last_error),
		createdBy: optStr(r.created_by),
		createdAt: num(r.created_at),
		updatedAt: num(r.updated_at),
	};
}

function toWatcherRun(r: Row): WatcherRunInfo {
	return {
		id: str(r.id),
		watcherId: str(r.watcher_id),
		threadKey: str(r.thread_key),
		eventKey: str(r.event_key),
		attempts: num(r.attempts ?? 1),
		status: oneOf(
			r.status,
			["ok", "skipped", "error", "failed"],
			"error",
		) as WatcherRunStatus,
		detail: optStr(r.detail),
		startedAt: num(r.started_at),
		finishedAt: optNum(r.finished_at),
	};
}

function toInboxEntryState(r: Row): InboxEntryState {
	return {
		actorId: str(r.actor_id),
		targetKey: str(r.target_key),
		following:
			r.following === null || r.following === undefined
				? null
				: num(r.following) !== 0,
		unreadFrom: optStr(r.unread_from),
		snoozedUntil: optNum(r.snoozed_until),
		updatedAt: num(r.updated_at),
	};
}

const T = {
	messages: [
		toMessage,
		"id threadId fromId fromName to=to_spec body priority replyTo expectReply createdAt originMachine receivedAt tracked imageRefs:json replyRefs:json originOperator sentAs payload=payload_json:json",
	],
	receipts: [(r: Row) => toReceipt(r), ""],
	pool_members: ["nodeId name login:optStr verdict:enum(deny|allow) at:num"],
	audit: ["at:num principal op target:optStr detail:optStr ok:bool"],
	outbox: [
		"peer=peer_machine messageId targetIds:arr attempts:num nextAttemptAt:num lastError:optStr createdAt:num expiresAt:num sender:optStr",
		"peer=peer_machine messageId targetIds:json attempts nextAttemptAt createdAt expiresAt sender",
	],
	fed_tracking: ["messageId machineId targets:arr sig until:num"],
	peers: [
		"machineId name node:optStr dnsName:optStr port:optNum allowed:bool pulsarVersion:optStr fedProtocol:json lastSeen:num",
		"machineId name node dnsName allowed:bool pulsarVersion fedProtocol:json lastSeen createdAt port",
	],
	agent_lineage: ["", "agentId parentId kind createdAt"],
	agent_archives: ["", "agentId archivedAt archivedBy"],
	agent_profiles: [
		"id name harness:optStr model:optStr effort:optStr mode:optStr worktree:bool copyEnv:bool tags:arr promptPrefix:optStr setupCmd:optStr updatedAt:num",
	],
	project_prefs: [
		"root defaultProfileId:optStr copyEnv:bool setupCmd:optStr updatedAt:num",
	],
	turn_checkpoints: [
		"id agentId agentName cwd repoRoot turnId:optU eventId:optU label:optU headSha:optU ref commitSha treeSha filesChanged:num createdAt:num",
	],
	commit_attributions: [
		(r: Row) =>
			readRow<AttributionRow>(
				"sha repoRoot agentId agentName harness machine branch:optU turnId:optU eventId:optU summary:optU recordedAt:num",
				r,
				{ shortSha: str(r.sha).slice(0, 8) },
			),
		"sha repoRoot agentId agentName harness machine branch turnId eventId summary recordedAt",
	],
	agent_summaries: ["", "agentId summary turnId updatedAt"],
	rooms: [
		"slug title goal:optStr kind:enum(swarm,committee|room) createdBy createdByName archived:bool createdAt:num updatedAt:num",
	],
	room_members: [
		"roomSlug memberId memberName role:enum(coordinator,worker,verifier,monitor,operator|member) joinedAt:num lastReadSeq:num",
	],
	room_messages: [
		toRoomMessage,
		"id roomSlug seq:num fromId fromName fromHarness:optStr fromKind:enum(operator,system|agent) body mentions=mentions_json:arr replyTo:optStr pinned:bool createdAt:num idempotencyKey=idempotency_key:optStr blocks=blocks_json:json provenance=provenance_json:json labels=labels_json:json",
	],
	lanes: [
		"slug title goal:optStr roomSlug:optStr createdBy:optStr createdAt:num updatedAt:num archivedAt:optNum",
		"slug title goal roomSlug createdBy createdAt updatedAt",
	],
	lane_tasks: [
		toLaneTask,
		"id laneSlug title description priority deps:json files:json maxAttempts labels:json createdBy roomThreadId createdAt updatedAt",
	],
	schedules: [
		"id name kind:enum(heartbeat|cron) expr:optStr intervalSec:optNum target prompt skipIfBusy:bool1 status:enum(paused|active) nextRunAt:optNum lastRunAt:optNum lastStatus:enum(ok,skipped,error|) lastError:optStr createdBy:optStr createdAt:num updatedAt:num",
		"id name kind expr intervalSec target prompt skipIfBusy:bool nextRunAt createdBy createdAt updatedAt",
	],
	schedule_runs: [
		"id scheduleId startedAt:num finishedAt:optNum status detail:optStr",
	],
	workflow_runs: [
		toWorkflowRun,
		"id name args:json status exitCode stdout stderr startedAt finishedAt triggeredBy",
	],
	hitl_requests: [
		"id messageId agentId agentName kind:enum(visual,secret|choices) title:optStr body payload=payload_json:jsonReq status:enum(answered,dismissed,expired|pending) answer=answer_json:json createdAt:num answeredAt:optNum",
		"id messageId agentId agentName kind title body payload=payload_json:json createdAt",
	],
	command_rules: [
		"id pattern match=match_type:enum(regex,contains|prefix) action:enum(deny,allow|confirm) reason:optStr enabled:bool1 createdAt:num updatedAt:num",
	],
} as const;
type TKey = keyof typeof T;
interface TableRow {
	messages: Message;
	receipts: Receipt;
	pool_members: PoolMemberRow;
	audit: AuditRow;
	outbox: OutboxEntry;
	fed_tracking: TrackedCopy;
	peers: PeerRecord;
	agent_profiles: AgentProfile;
	project_prefs: ProjectPrefs;
	turn_checkpoints: StoredCheckpoint;
	commit_attributions: AttributionRow;
	rooms: StoredRoom;
	room_members: RoomMemberInfo;
	room_messages: RoomMessageInfo;
	lanes: Omit<LaneSummary, "counts">;
	lane_tasks: LaneTaskInfo;
	schedules: ScheduleInfo;
	schedule_runs: ScheduleRunInfo;
	workflow_runs: WorkflowRunInfo;
	hitl_requests: HitlRequestInfo;
	command_rules: CommandRule;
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
	private col(t: string, c: string, w: string, ...a: SqlParam[]) {
		return this.one(`SELECT ${c} AS v FROM ${t} WHERE ${w}`, ...a)?.v;
	}
	private u(t: string, s: string, w: string, ...a: SqlParam[]) {
		return this.changes(`UPDATE ${t} SET ${s} WHERE ${w}`, ...a);
	}
	private rcpt(s: string, w: string, ...a: SqlParam[]) {
		return this.u("receipts", s, w, ...a);
	}
	private lt(s: string, w: string, ...a: SqlParam[]) {
		return this.u("lane_tasks", s, w, ...a);
	}
	private dec<K extends keyof TableRow>(t: K, r: Row): TableRow[K] {
		const m = T[t][0];
		return (typeof m === "string" ? readRow(m, r) : m(r)) as TableRow[K];
	}
	private del(t: string, w: string, ...a: SqlParam[]) {
		return this.changes(`DELETE FROM ${t} WHERE ${w}`, ...a);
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
			const upd =
				opts.update === ""
					? []
					: opts.update
						? parseSpec(opts.update).map((t) => t.col)
						: cols;
			const sets = upd.map((c) => `${c}=excluded.${c}`);
			if (opts.extraSet) sets.push(opts.extraSet);
			tail = ` ON CONFLICT(${opts.conflict}) DO UPDATE SET ${sets.join(",")}`;
		}
		return this.stmt(
			`INSERT${opts?.or ? ` OR ${opts.or}` : ""} INTO ${table}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})${tail}`,
		).run(...encodeVals(tokens, src));
	}
	private g<K extends keyof TableRow>(
		t: K,
		w: string,
		...a: SqlParam[]
	): TableRow[K] | null {
		const row = this.one(`SELECT * FROM ${t} WHERE ${w} LIMIT 1`, ...a);
		return row ? this.dec(t, row) : null;
	}
	private l<K extends keyof TableRow>(
		t: K,
		tail: string,
		...a: SqlParam[]
	): TableRow[K][] {
		return this.all(`SELECT * FROM ${t}${tail ? ` ${tail}` : ""}`, ...a).map(
			(r) => this.dec(t, r),
		);
	}
	private putT(
		t: TKey,
		src: Record<string, unknown>,
		opts?: Parameters<Store["put"]>[3],
	) {
		const e = T[t];
		return this.put(t, src, (e.length > 1 ? e[1] : e[0]) as string, opts);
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
		return this.l("pool_members", "ORDER BY name");
	}
	setPoolMember(m: PoolMemberRow) {
		this.putT("pool_members", { ...m }, { conflict: "node_id" });
	}
	removePoolMember(nodeId: string) {
		this.del("pool_members", "node_id = ?", nodeId);
	}
	receiptIdsWithPrefix(messageId: string, prefix: string): Set<string> {
		const q =
			"SELECT agent_id FROM receipts WHERE message_id = ? AND agent_id >= ? AND agent_id < ?";
		return new Set(
			this.all(q, messageId, prefix, `${prefix}\uffff`).map((r) =>
				str(r.agent_id),
			),
		);
	}
	removePeer(machineId: string) {
		this.del("peers", "machine_id = ?", machineId);
	}
	machineId(): string {
		this.machine ??= str(this.col("meta", "value", "key = 'machine_id'"));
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
			given?: SentText;
		} = {},
	): boolean {
		this.writes++;
		const row = {
			...m,
			expectReply: m.expectReply ? 1 : 0,
			tracked: m.tracked ?? 0,
			originMachine: opts.originMachine ?? null,
			receivedAt: opts.receivedAt ?? m.createdAt,
			replyRefs: opts.replyRefs ?? null,
			originOperator: opts.originOperator ?? null,
			sentAs:
				opts.given &&
				(opts.given.body !== m.body || opts.given.priority !== m.priority)
					? `${opts.given.priority}:${sentHash(m.id, opts.given.body)}`
					: null,
		};
		return num(this.putT("messages", row, { or: "IGNORE" }).changes) > 0;
	}
	/** Whether the sender gave this text. A plugin can change it before it is stored. */
	sentWith(m: Message, given: Pick<SentText, "body"> & Partial<SentText>) {
		const sentAs = optStr(this.col("messages", "sent_as", "id=?", m.id));
		const [priority, hash] = sentAs?.split(":") ?? [m.priority];
		return (
			(given.priority === undefined || given.priority === priority) &&
			(hash ? hash === sentHash(m.id, given.body) : given.body === m.body)
		);
	}
	addAddressedMessage(
		message: Message,
		recipients: string[],
		given?: SentText,
	) {
		const replyRefs = Object.fromEntries(
			recipients.map((id) => [id, randomUUID()]),
		);
		return this.addMessage(message, { replyRefs, given });
	}
	revokeSessionDeliveries(agentId: string) {
		this.writes++;
		const q = `INSERT OR IGNORE INTO receipts(message_id,agent_id,agent_name,state,updated_at,sharing_revoked) SELECT m.id, path.key, path.key, 'withdrawn', ?, 1 FROM messages m, json_each(m.reply_refs) path WHERE (m.from_id=? OR path.key=?) AND NOT EXISTS (SELECT 1 FROM receipts WHERE message_id=m.id AND agent_id=path.key)`;
		this.run(q, Date.now(), agentId, agentId);
		const s = `sharing_revoked=1,state=CASE WHEN ${FROM.withdraw} THEN 'withdrawn' ELSE state END,due_at=NULL`;
		const w =
			"agent_id=? OR message_id IN (SELECT id FROM messages WHERE from_id=?)";
		this.u("receipts", s, w, agentId, agentId);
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
		const w = "message_id=? AND agent_id=? AND proof_required=0";
		this.rcpt(
			"proof_required=1,reply_revision=?,reply_operator=?",
			w,
			revision ?? null,
			operator ?? null,
			messageId,
			agentId,
		);
	}
	replyGrant(messageId: string, agentId: string) {
		const q =
			"SELECT proof_required, reply_revision, reply_operator FROM receipts WHERE message_id=? AND agent_id=?";
		const row = this.one(q, messageId, agentId);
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
		const spec = "id login agent path mimeType size sha256 expiresAt=expires";
		this.put("uploaded_images", { id, login, agent, ...image }, spec);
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
		const ins = `INSERT OR IGNORE INTO outgoing_media(agent,digest,bytes) SELECT ?,?,? WHERE (SELECT count(*)<256 AND coalesce(sum(bytes),0)+? <= 33554432 FROM outgoing_media WHERE agent=?)`;
		this.run(ins, agent, digest, bytes, bytes, agent);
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
		const q =
			"SELECT ref FROM outgoing_previews WHERE agent=? AND message_id=? AND published=1 ORDER BY rowid";
		return this.mapAll(
			q,
			(row) => JSON.parse(str(row.ref)) as OutgoingPreview,
			agent,
			messageId,
		);
	}
	getMessage(id: string) {
		return this.g("messages", "id=?", id);
	}

	setReceipt(
		r: Receipt,
		resumeKey?: string | null,
		queuedAction: QueuedDeliveryAction = "wait",
	): boolean {
		this.writes++;
		const att = RECEIPT_ATTEMPT;
		const sql = `INSERT INTO receipts (message_id, agent_id, agent_name, state, via, detail, updated_at, attempt, result, resume_key, queued_action, ordered_done) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, COALESCE(?8, 1), ?9, ?10, ?11, ?12) ON CONFLICT(message_id, agent_id) DO UPDATE SET state = excluded.state, via = COALESCE(excluded.via, receipts.via), detail = excluded.detail, updated_at = excluded.updated_at, ordered_done = excluded.ordered_done, queued_action = excluded.queued_action, attempt = ${att}, result = COALESCE(excluded.result, receipts.result), resume_key = COALESCE(receipts.resume_key, excluded.resume_key), provider_thread = CASE WHEN ${att} > receipts.attempt THEN NULL ELSE receipts.provider_thread END, provider_input = CASE WHEN ${att} > receipts.attempt THEN NULL ELSE receipts.provider_input END, provider_check_at = CASE WHEN ${att} > receipts.attempt THEN NULL ELSE receipts.provider_check_at END WHERE receipts.sharing_revoked=0 AND ${REPORT_ALLOWED}`;
		const a: SqlParam[] = [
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
		];
		return this.changes(sql, ...a);
	}

	reserveProviderDelivery(
		messageId: string,
		agentId: string,
		identity: ProviderDelivery | null,
	) {
		if (!identity) {
			const s =
				"state='queued',via=NULL,provider_thread=NULL,provider_input=NULL,provider_check_at=NULL";
			this.rcpt(
				s,
				`message_id=? AND agent_id=? AND via='codex-queue-pending' AND ${FROM.release}`,
				messageId,
				agentId,
			);
			return true;
		}
		const s =
			"state='sent',via='codex-queue-pending',due_at=NULL,provider_thread=?,provider_input=?,provider_check_at=?";
		const w = `message_id=? AND agent_id=? AND ${FROM.reserve} AND provider_input IS NULL`;
		return this.rcpt(
			s,
			w,
			identity.threadId,
			identity.inputId,
			Date.now() + 15_000,
			messageId,
			agentId,
		);
	}
	dueProviderDeliveries(now: number) {
		const q = `SELECT r.*, COALESCE(m.received_at, m.created_at) AS created_at FROM receipts r JOIN messages m ON m.id=r.message_id WHERE provider_check_at <= ? AND state IN ('sent','unknown') ORDER BY provider_check_at LIMIT 4`;
		return this.mapAll(
			q,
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
	recheckProviderDelivery(r: Receipt, id: ProviderDelivery, at: number | null) {
		const w =
			"message_id=? AND agent_id=? AND provider_thread=? AND provider_input=? AND state IN ('sent','unknown')";
		this.rcpt(
			"provider_check_at=?",
			w,
			at,
			r.messageId,
			r.agentId,
			id.threadId,
			id.inputId,
		);
	}
	confirmProviderDelivery(r: Receipt, id: ProviderDelivery, now: number) {
		const s =
			"state='delivered',via='codex-queue-consumed',detail=NULL,updated_at=?,provider_check_at=NULL,due_at=NULL";
		const w = `message_id=? AND agent_id=? AND provider_thread=? AND provider_input=? AND ${FROM.provider}`;
		return this.rcpt(
			s,
			w,
			now,
			r.messageId,
			r.agentId,
			id.threadId,
			id.inputId,
		);
	}
	recoverNativeHookReceipts() {
		const s = "state='unknown',due_at=NULL,detail=?,updated_at=?";
		const w = `${FROM.restart} AND via IN ('native-hook','native-wake','codex-queue-pending') AND (instr(agent_id, '/') = 0 OR (instr(agent_id, ':') BETWEEN 1 AND instr(agent_id, '/') - 1 AND substr(agent_id, instr(agent_id, '/'), 5) = '/sub:'))`;
		const msg =
			"Delivery unknown: the daemon restarted before the native session confirmed submission.";
		this.rcpt(s, w, msg, Date.now());
	}
	setTracked(messageId: string, level: 0 | 1 | 2) {
		this.u("messages", "tracked=?", "id=?", level, messageId);
	}
	receipt(messageId: string, agentId: string) {
		return this.g(
			"receipts",
			"message_id=? AND agent_id=?",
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
		const s = "via=?,delivered_gen=?,due_at=?,detail=?,updated_at=?";
		const w =
			"message_id = ? AND agent_id = ? AND state = 'sent' AND EXISTS (SELECT 1 FROM messages WHERE id = receipts.message_id AND priority = 'urgent') AND (via = 'extension' OR (via = ? AND delivered_gen = ?))";
		const changed = this.rcpt(
			s,
			w,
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
		const w =
			"message_id = ? AND agent_id = ? AND state = 'sent' AND via IN (?,?)";
		return optStr(
			this.col(
				"receipts",
				"delivered_gen",
				w,
				message,
				agent,
				PI_STEER_OWNED,
				ACP_STEER_OWNED,
			),
		);
	}
	pendingAcpSteers(now: number): { receipt: Receipt; owner: string }[] {
		const q =
			"SELECT * FROM receipts WHERE due_at<=? AND state='sent' AND via IN (?,?) ORDER BY due_at LIMIT 200";
		return this.mapAll(
			q,
			(r) => ({ receipt: toReceipt(r), owner: str(r.delivered_gen ?? "") }),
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
		const q =
			"SELECT message_id AS messageId, agent_id AS agentId FROM receipts WHERE resume_key = ? AND state IN ('queued', 'held')";
		return this.all(q, key) as unknown as Pick<
			Receipt,
			"messageId" | "agentId"
		>[];
	}
	private pending(w: string, ...a: SqlParam[]) {
		return this.mapAll(`${PENDING_SELECT} AND ${w}`, toPending, ...a);
	}
	pendingDelivery(messageId: string, agentId: string) {
		return (
			this.pending("r.message_id=? AND r.agent_id=?", messageId, agentId)[0] ??
			null
		);
	}
	pendingFor(agentId: string) {
		return this.pending("r.agent_id=? ORDER BY m.created_at, m.rowid", agentId);
	}
	pendingByResumeKey(key: string) {
		return this.pending("r.resume_key=? ORDER BY m.created_at, m.rowid", key);
	}
	dueDeliveries(now: number, limit = 200) {
		const w =
			"r.due_at IS NOT NULL AND r.due_at<=? ORDER BY r.due_at, m.created_at, m.rowid LIMIT ?";
		return this.pending(w, now, limit);
	}
	clearFinalDue() {
		this.rcpt("due_at=NULL", `due_at IS NOT NULL AND state IN ${FINAL_SQL}`);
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
		const keys = (
			["dueAt", "queuedAction", "deliveredGen", "ackedAt", "resumeKey"] as const
		).filter((k) => f[k] !== undefined);
		if (keys.length) {
			const s = keys.map((k) => `${snake(k)}=?`).join(",");
			this.rcpt(
				s,
				"message_id=? AND agent_id=?",
				...keys.map((k) => f[k]!),
				messageId,
				agentId,
			);
		}
	}
	moveReceipt(
		messageId: string,
		fromAgentId: string,
		toAgentId: string,
		toName: string,
	) {
		this.writes++;
		const q =
			"UPDATE OR IGNORE receipts SET agent_id = ?, agent_name = ? WHERE message_id = ? AND agent_id = ?";
		this.run(q, toAgentId, toName, messageId, fromAgentId);
	}
	receiptsFor(messageId: string) {
		return this.l("receipts", "WHERE message_id=?", messageId);
	}
	receiptPage(
		messageId: string,
		state: ReceiptState | null,
		offset: number,
		limit: number,
	) {
		const t = `WHERE message_id=?${state ? " AND state=?" : ""} ORDER BY agent_name, agent_id LIMIT ? OFFSET ?`;
		return this.l(
			"receipts",
			t,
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
		const q =
			"SELECT agent_id FROM receipts WHERE state = 'queued' GROUP BY agent_id HAVING COUNT(*) >= ?";
		const result = new Set(this.all(q, cap).map((r) => str(r.agent_id)));
		this.fullInboxesCache = { writes: this.writes, cap, result };
		return result;
	}

	metaByPrefix(prefix: string) {
		const q = "SELECT key, value FROM meta WHERE key >= ? AND key < ?";
		return this.mapAll(
			q,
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
	audit(row: Omit<AuditRow, "at"> & { at?: number }) {
		this.putT("audit", { ...row, at: row.at ?? Date.now() });
	}
	auditLog(limit = 50) {
		return this.l("audit", "ORDER BY id DESC LIMIT ?", limit);
	}

	receiptTotals(messageId: string): Partial<Record<ReceiptState, number>> {
		const totals: Partial<Record<ReceiptState, number>> = {};
		const q =
			"SELECT state, COUNT(*) AS n FROM receipts WHERE message_id = ? GROUP BY state";
		for (const r of this.all(q, messageId))
			totals[r.state as ReceiptState] = num(r.n);
		return totals;
	}
	fromHumansTo(agentId: string, limit = 5) {
		const q = `SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND (m.from_id LIKE 'user:%' OR m.from_id LIKE '%/user:%') ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`;
		return this.mapAll(q, toMessage, agentId, limit);
	}
	confirmTranscriptDelivery(
		agentId: string,
		messageId: string,
		attempt: number,
	) {
		const w = `agent_id = ? AND message_id = ? AND attempt = ? AND ${FROM.transcript} AND (via IS NULL OR via NOT IN (?, ?))`;
		if (
			this.rcpt(
				"state='delivered',updated_at=?",
				w,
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
		const q = `SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND r.state = 'queued' AND ${IN_CONVERSATION} AND (? IS NULL OR (m.created_at, m.rowid) > (SELECT created_at, rowid FROM messages WHERE id = ? AND created_at = ?)) ORDER BY m.created_at, m.rowid LIMIT ?`;
		return this.mapAll(
			q,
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
		const q = `SELECT COUNT(*) AS n FROM receipts r WHERE agent_id = ? AND state = 'queued' AND ${IN_CONVERSATION}`;
		return num(this.one(q, agentId, ...scopeArgs(scope))!.n);
	}
	markRead(agentId: string, messageIds: string[], now: number) {
		this.writes++;
		const s = this.stmt(
			`UPDATE receipts SET state = 'read', updated_at = ? WHERE agent_id = ? AND message_id = ? AND ${FROM.inboxRead}`,
		);
		for (const id of messageIds) s.run(now, agentId, id);
	}
	markReplied(agentId: string, messageId: string, now: number) {
		this.writes++;
		this.rcpt(
			"state='replied',updated_at=?",
			`agent_id = ? AND message_id = ? AND ${FROM.reply}`,
			now,
			agentId,
			messageId,
		);
	}
	held(agentId: string, scope?: string | null) {
		const q = `SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND r.state = 'held' AND ${IN_CONVERSATION} ORDER BY m.created_at, m.rowid`;
		return this.mapAll(q, toMessage, agentId, ...scopeArgs(scope));
	}
	queueFor(agentId: string, limit = 200, scope?: string | null) {
		const q = `SELECT m.*, r.message_id AS r_message_id, r.agent_id AS r_agent_id, r.agent_name AS r_agent_name, r.state AS r_state, r.via AS r_via, r.detail AS r_detail, r.updated_at AS r_updated_at, r.attempt AS r_attempt, r.due_at AS r_due_at, r.queued_action FROM messages m JOIN receipts r ON r.message_id = m.id WHERE r.agent_id = ? AND r.state IN ('queued', 'held', 'sent') AND ${IN_CONVERSATION} ORDER BY m.created_at, m.rowid LIMIT ?`;
		return this.mapAll(
			q,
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
		const s =
			"state='withdrawn',via='operator',detail=?,updated_at=?,due_at=NULL";
		const w = `message_id = ? AND agent_id = ? AND ${FROM.withdraw}`;
		return this.rcpt(s, w, detail, now, messageId, agentId);
	}
	setMessageBody(messageId: string, body: string) {
		this.writes++;
		const old = this.getMessage(messageId);
		const refs =
			old?.imageRefs && retainedImageRefs(old.imageRefs, old.body, body);
		this.u(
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
		return this.l(
			"messages",
			"WHERE reply_to=? ORDER BY created_at ASC",
			messageId,
		);
	}
	thread(threadId: string, limit = 200, agentId: string | null = null) {
		const q = agentId
			? `SELECT m.* FROM messages m WHERE thread_id = ? AND (m.from_id = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.agent_id = ?)) ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`
			: "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?";
		return this.mapAll(
			q,
			toMessage,
			threadId,
			...(agentId ? [agentId, agentId] : []),
			limit,
		).reverse();
	}
	search(agentId: string | null, query: string, limit = 50) {
		const like = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
		const q = agentId
			? `SELECT DISTINCT m.* FROM messages m LEFT JOIN receipts r ON r.message_id = m.id WHERE (m.from_id = ? OR r.agent_id = ?) AND m.body LIKE ? ESCAPE '\\' ORDER BY m.created_at DESC LIMIT ?`
			: "SELECT * FROM messages WHERE body LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?";
		return this.mapAll(
			q,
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
		const w = "agent_id NOT IN (SELECT value FROM json_each(?))";
		this.del("agent_names", w, JSON.stringify(liveIds));
	}
	saveIdentity(agentId: string, id: SavedIdentity, now: number) {
		const spec = "agentId name tags:json activity=summary inbound updatedAt";
		const upd = "name tags activity=summary inbound updatedAt";
		this.put("identities", { agentId, ...id, updatedAt: now }, spec, {
			conflict: "agent_id",
			update: upd,
		});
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
		const oldMsgs =
			"message_id IN (SELECT id FROM messages WHERE created_at < ?)";
		this.del("receipts", oldMsgs, cutoff);
		this.del("outgoing_previews", `published=0 AND ${oldMsgs}`, cutoff);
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
		const w = "peer_machine=? AND message_id=?";
		const existing = this.col("outbox", "target_ids", w, peer, messageId);
		const ids = existing
			? [...new Set([...jsonArr(existing), ...targetIds])]
			: targetIds;
		const row = {
			peer,
			messageId,
			targetIds: ids,
			attempts: 0,
			nextAttemptAt: now,
			createdAt: now,
			expiresAt,
			sender,
		};
		const extraSet = "sender=COALESCE(excluded.sender,outbox.sender)";
		this.putT("outbox", row, {
			conflict: "peer_machine, message_id",
			update: "targetIds nextAttemptAt",
			extraSet,
		});
	}
	outboxDue(peer: string, now: number, limit = 200) {
		return this.l(
			"outbox",
			"WHERE peer_machine=? AND next_attempt_at<=? ORDER BY created_at LIMIT ?",
			peer,
			now,
			limit,
		);
	}
	outboxDuePeers(now: number) {
		const q =
			"SELECT DISTINCT peer_machine FROM outbox WHERE next_attempt_at<=?";
		return this.all(q, now).map((r) => str(r.peer_machine));
	}
	outboxFor(peer: string) {
		return this.l("outbox", "WHERE peer_machine=? ORDER BY created_at", peer);
	}
	hasOutgoingReply(peer: string, messageId: string, fromId: string) {
		const q =
			"SELECT 1 FROM messages m JOIN outbox o ON o.message_id=m.id WHERE m.reply_to=? AND m.from_id=? AND o.peer_machine=? LIMIT 1";
		return Boolean(this.one(q, messageId, fromId, peer));
	}
	outboxMarkSending(peer: string, messageIds: string[], on: boolean) {
		for (const id of messageIds) {
			const k = `${peer}\0${id}`;
			if (on) this.outboxSending.add(k);
			else this.outboxSending.delete(k);
		}
	}
	outboxIsSending(peer: string, messageId: string) {
		return this.outboxSending.has(`${peer}\0${messageId}`);
	}
	outboxDone(peer: string, messageId: string) {
		this.del("outbox", "peer_machine=? AND message_id=?", peer, messageId);
	}
	outboxRetry(peer: string, messageId: string, next: number, error: string) {
		const s = "attempts=attempts+1,next_attempt_at=?,last_error=?";
		this.u(
			"outbox",
			s,
			"peer_machine=? AND message_id=?",
			next,
			error.slice(0, 500),
			peer,
			messageId,
		);
	}
	outboxDropTarget(peer: string, messageId: string, targetId: string): boolean {
		if (this.outboxIsSending(peer, messageId)) return false;
		const w = "peer_machine=? AND message_id=?";
		const raw = this.col("outbox", "target_ids", w, peer, messageId);
		if (!raw) return false;
		const ids = jsonArr(raw);
		if (!ids.includes(targetId)) return false;
		const left = ids.filter((id) => id !== targetId);
		this.writes++;
		if (!left.length) this.outboxDone(peer, messageId);
		else
			this.u(
				"outbox",
				"target_ids=?",
				w,
				JSON.stringify(left),
				peer,
				messageId,
			);
		return true;
	}
	outboxWake(peer: string, now: number) {
		this.u("outbox", "next_attempt_at=?", "peer_machine=?", now, peer);
	}
	outboxExpire(now: number) {
		const rows = this.l("outbox", "WHERE expires_at<=?", now);
		if (rows.length) this.del("outbox", "expires_at<=?", now);
		return rows;
	}
	trackSet(t: TrackedCopy) {
		this.putT(
			"fed_tracking",
			{ ...t },
			{ conflict: "message_id", update: "machineId targets sig until" },
		);
	}
	trackSig(messageId: string, sig: string) {
		this.u("fed_tracking", "sig=?", "message_id=?", sig, messageId);
	}
	tracked(now: number) {
		this.del("fed_tracking", "until<?", now);
		return this.l("fed_tracking", "");
	}
	savePeer(p: PeerRecord, now: number) {
		const o = {
			conflict: "machine_id",
			update: "name node dnsName allowed pulsarVersion fedProtocol lastSeen",
			extraSet: "port=COALESCE(peers.port,excluded.port)",
		};
		this.putT("peers", { ...p, createdAt: now }, o);
	}
	peers() {
		return this.l("peers", "ORDER BY name");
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
		this.archivesCache ??= new Set(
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
		const o = { conflict: "agent_id", update: "parentId kind createdAt" };
		this.putT("agent_lineage", { agentId, parentId, kind, createdAt: now }, o);
		this.lineageCache?.set(agentId, { parentId, kind });
		this.viewVersionCounter++;
	}
	getLineage(agentId: string) {
		return this.loadLineage().get(agentId) ?? null;
	}
	lineageChildren(parentId: string) {
		const q =
			"SELECT agent_id FROM agent_lineage WHERE parent_id=? ORDER BY created_at DESC";
		return this.mapAll(q, (r) => str(r.agent_id), parentId);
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
		const o = { conflict: "agent_id", update: "archivedAt archivedBy" };
		this.putT("agent_archives", { agentId, archivedAt: now, archivedBy }, o);
		this.archivesCache?.add(agentId);
		this.viewVersionCounter++;
	}
	unarchiveAgent(agentId: string): boolean {
		const changed = this.del("agent_archives", "agent_id=?", agentId);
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
		return this.l("agent_profiles", "ORDER BY LOWER(name), updated_at DESC");
	}
	getProfile(idOrName: string): AgentProfile | null {
		const k = idOrName.trim();
		return k
			? this.g("agent_profiles", "id=? OR LOWER(name)=LOWER(?)", k, k)
			: null;
	}
	upsertProfile(
		input: Omit<AgentProfile, "id" | "updatedAt"> & { id?: string },
		now = Date.now(),
	): AgentProfile {
		const name = input.name.trim();
		if (!name) throw new Error("Profile name is required.");
		const existing = this.col(
			"agent_profiles",
			"id",
			"LOWER(name)=LOWER(?)",
			name,
		);
		const id =
			input.id?.trim() ||
			(existing
				? str(existing)
				: `prof_${randomUUID().replaceAll("-", "").slice(0, 12)}`);
		if (existing && str(existing) !== id)
			throw new Error(`A profile named "${name}" already exists.`);
		const tags = Array.isArray(input.tags)
			? input.tags.map((t) => t.trim()).filter(Boolean)
			: [];
		this.putT(
			"agent_profiles",
			{ ...input, id, name, tags, updatedAt: now },
			{ conflict: "id" },
		);
		return this.getProfile(id)!;
	}
	deleteProfile(idOrName: string) {
		const k = idOrName.trim();
		return k
			? this.del("agent_profiles", "id=? OR LOWER(name)=LOWER(?)", k, k)
			: false;
	}
	getProjectPrefs(root: string) {
		return this.g("project_prefs", "root=?", root);
	}
	setProjectPrefs(
		prefs: Omit<ProjectPrefs, "updatedAt">,
		now = Date.now(),
	): ProjectPrefs {
		this.putT(
			"project_prefs",
			{ ...prefs, updatedAt: now },
			{ conflict: "root" },
		);
		return this.getProjectPrefs(prefs.root)!;
	}
	getAgentControlPolicy(): AgentControlPolicy {
		return oneOf(
			this.metaGet("agent_control_policy") ?? "auto-owned",
			["auto-owned", "deny"],
			"confirm",
		);
	}
	setAgentControlPolicy(policy: AgentControlPolicy) {
		this.metaSet("agent_control_policy", policy);
	}

	saveCheckpoint(cp: StoredCheckpoint) {
		this.putT("turn_checkpoints", { ...cp }, { or: "REPLACE" });
	}
	listCheckpoints(agentId: string, limit = 30) {
		return this.l(
			"turn_checkpoints",
			"WHERE agent_id=? ORDER BY created_at DESC LIMIT ?",
			agentId,
			limit,
		);
	}
	getCheckpoint(idOrRef: string, agentId?: string) {
		const w = `(id=? OR ref=?)${agentId ? " AND agent_id=?" : ""}`;
		const a = agentId ? [idOrRef, idOrRef, agentId] : [idOrRef, idOrRef];
		return this.g("turn_checkpoints", w, ...a);
	}
	pruneCheckpoints(agentId: string, keep = 30) {
		const t = "WHERE agent_id=? ORDER BY created_at DESC LIMIT -1 OFFSET ?";
		const rows = this.l("turn_checkpoints", t, agentId, keep);
		for (const r of rows) this.del("turn_checkpoints", "id=?", r.id);
		return rows;
	}
	recordCommitAttribution(attr: Omit<AttributionRow, "shortSha">) {
		const extraSet =
			"branch=COALESCE(excluded.branch,commit_attributions.branch),turn_id=COALESCE(excluded.turn_id,commit_attributions.turn_id),event_id=COALESCE(excluded.event_id,commit_attributions.event_id),summary=COALESCE(excluded.summary,commit_attributions.summary)";
		this.putT("commit_attributions", attr, {
			conflict: "sha",
			update: "",
			extraSet,
		});
	}
	getCommitAttribution(shaOrPrefix: string, repoRoot?: string) {
		const sha = shaOrPrefix.trim().toLowerCase();
		if (!/^[0-9a-f]{4,64}$/.test(sha)) return null;
		const root = repoRoot?.trim() || undefined;
		const w = `${root ? "repo_root=? AND " : ""}(sha=? OR sha LIKE ?) ORDER BY recorded_at DESC`;
		const a = [...(root ? [root] : []), sha, `${sha}%`];
		return this.g("commit_attributions", w, ...a);
	}
	listAgentCommits(agentId: string, limit = 20) {
		const w = "WHERE agent_id=? ORDER BY recorded_at DESC LIMIT ?";
		return this.l("commit_attributions", w, agentId, limit);
	}
	setAgentSummary(agentId: string, summary: string, turnId?: string) {
		const clean = summary.trim();
		if (!clean) return;
		this.loadSummariesCache().set(agentId, clean);
		this.viewVersionCounter++;
		const extraSet =
			"turn_id=COALESCE(excluded.turn_id,agent_summaries.turn_id)";
		const row = { agentId, summary: clean, turnId, updatedAt: Date.now() };
		this.putT("agent_summaries", row, {
			conflict: "agent_id",
			update: "summary updatedAt",
			extraSet,
		});
	}
	getAgentSummary(agentId: string) {
		return this.loadSummariesCache().get(agentId);
	}
	private loadSummariesCache(): Map<string, string> {
		if (!this.summariesCache) {
			const rows = this.all("SELECT agent_id, summary FROM agent_summaries");
			this.summariesCache = new Map(
				rows.map((r) => [str(r.agent_id), str(r.summary)]),
			);
		}
		return this.summariesCache;
	}

	private touchRoom(slug: string, now = Date.now()) {
		this.u("rooms", "updated_at=?", "slug=?", now, slug);
	}
	upsertRoom(
		input: Pick<StoredRoom, "slug" | "title" | "createdBy" | "createdByName"> &
			Partial<Pick<StoredRoom, "goal" | "kind">> & { now?: number },
	): { room: StoredRoom; created: boolean } {
		const now = input.now ?? Date.now();
		const created = !this.getRoom(input.slug);
		const row = {
			...input,
			kind: input.kind ?? "room",
			archived: 0,
			createdAt: now,
			updatedAt: now,
		};
		const extraSet =
			"title=CASE WHEN length(excluded.title)>0 THEN excluded.title ELSE rooms.title END,goal=COALESCE(excluded.goal,rooms.goal),kind=COALESCE(excluded.kind,rooms.kind),archived=0";
		this.putT("rooms", row, {
			conflict: "slug",
			update: "updatedAt",
			extraSet,
		});
		return { room: this.getRoom(input.slug)!, created };
	}
	updateRoom(
		slug: string,
		patch: Partial<Pick<StoredRoom, "title" | "goal" | "kind" | "archived">>,
	): StoredRoom | null {
		const cur = this.getRoom(slug);
		if (!cur) return null;
		const spec = "title goal kind archived:bool updatedAt";
		this.patchFrom(
			"rooms",
			{ ...cur },
			{ ...patch, updatedAt: Date.now() },
			spec,
			"slug=?",
			slug,
		);
		return this.getRoom(slug);
	}
	archiveRoom(slug: string, archived = true) {
		return this.updateRoom(slug, { archived });
	}
	getRoom(slug: string) {
		return this.g("rooms", "slug=?", slug);
	}
	listRooms(includeArchived = false) {
		const p = includeArchived
			? "ORDER BY archived ASC, "
			: "WHERE archived=0 ORDER BY ";
		return this.l("rooms", `${p}updated_at DESC`);
	}
	upsertRoomMember(
		input: Pick<RoomMemberInfo, "roomSlug" | "memberId" | "memberName"> &
			Partial<Pick<RoomMemberInfo, "role" | "joinedAt">>,
	) {
		const row = {
			...input,
			role: input.role ?? "member",
			joinedAt: input.joinedAt ?? Date.now(),
			lastReadSeq: 0,
		};
		const extraSet = "role=COALESCE(excluded.role,room_members.role)";
		this.putT("room_members", row, {
			conflict: "room_slug, member_id",
			update: "memberName",
			extraSet,
		});
	}
	removeRoomMember(roomSlug: string, memberId: string) {
		return this.del(
			"room_members",
			"room_slug=? AND member_id=?",
			roomSlug,
			memberId,
		);
	}
	getRoomMember(roomSlug: string, memberId: string) {
		return this.g(
			"room_members",
			"room_slug=? AND member_id=?",
			roomSlug,
			memberId,
		);
	}
	listRoomMembers(roomSlug: string) {
		return this.l(
			"room_members",
			"WHERE room_slug=? ORDER BY joined_at ASC",
			roomSlug,
		);
	}
	updateRoomMemberReadSeq(roomSlug: string, memberId: string, seq: number) {
		const s = "last_read_seq=MAX(last_read_seq,?)";
		this.u(
			"room_members",
			s,
			"room_slug=? AND member_id=?",
			seq,
			roomSlug,
			memberId,
		);
	}

	private insertRoomMessage(input: {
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
		idempotencyKey?: string | null;
		blocks?: MessageBlockInfo[] | null;
		provenance?: MessageProvenance | null;
		labels?: Record<string, string> | null;
	}): RoomMessageInfo {
		const now = input.createdAt ?? Date.now();
		const q =
			"SELECT COALESCE(MAX(seq),0) AS m FROM room_messages WHERE room_slug=?";
		const seq = num(this.one(q, input.roomSlug)?.m ?? 0) + 1;
		const msg: Record<string, unknown> = {
			id: input.id,
			roomSlug: input.roomSlug,
			seq,
			fromId: input.fromId,
			fromName: input.fromName,
			fromHarness: input.fromHarness ?? null,
			fromKind: input.fromKind ?? "agent",
			body: input.body,
			mentions: input.mentions ?? [],
			replyTo: input.replyTo ?? null,
			pinned: Boolean(input.pinned),
			createdAt: now,
			idempotencyKey: input.idempotencyKey ?? null,
			blocks: input.blocks?.length ? input.blocks : null,
			provenance: input.provenance ?? null,
			labels:
				input.labels && Object.keys(input.labels).length > 0
					? input.labels
					: {},
		};
		this.putT("room_messages", msg);
		this.touchRoom(input.roomSlug, now);
		return this.getRoomMessage(input.id)!;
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
		idempotencyKey?: string | null;
		blocks?: MessageBlockInfo[] | null;
		provenance?: MessageProvenance | null;
		labels?: Record<string, string> | null;
	}): RoomMessageInfo {
		return this.transaction(() => this.insertRoomMessage(input));
	}

	appendRoomMessageGuarded(
		input: Parameters<Store["appendRoomMessage"]>[0],
		guard: { afterSeq?: number },
	):
		| { status: "ok"; message: RoomMessageInfo }
		| { status: "deduplicated"; message: RoomMessageInfo }
		| { status: "conflict"; newerMessages: RoomMessageInfo[] } {
		return this.transaction(() => {
			if (input.idempotencyKey) {
				const dup = this.findRoomMessageByIdempotency(
					input.roomSlug,
					input.fromId,
					input.idempotencyKey,
				);
				if (dup) return { status: "deduplicated", message: dup };
			}
			if (guard.afterSeq !== undefined) {
				const newer = this.listRoomMessagesAfter(
					input.roomSlug,
					Math.trunc(guard.afterSeq),
					input.replyTo ?? null,
				);
				if (newer.length > 0)
					return { status: "conflict", newerMessages: newer };
			}
			return { status: "ok", message: this.insertRoomMessage(input) };
		});
	}

	findRoomMessageByIdempotency(
		roomSlug: string,
		fromId: string,
		idempotencyKey: string,
	): RoomMessageInfo | null {
		return this.g(
			"room_messages",
			"room_slug=? AND from_id=? AND idempotency_key=?",
			roomSlug,
			fromId,
			idempotencyKey,
		);
	}

	listRoomMessagesAfter(
		roomSlug: string,
		afterSeq: number,
		replyTo?: string | null,
		limit = 50,
	): RoomMessageInfo[] {
		if (replyTo) {
			return this.l(
				"room_messages",
				"WHERE room_slug=? AND seq>? AND (reply_to=? OR id=?) ORDER BY seq ASC LIMIT ?",
				roomSlug,
				afterSeq,
				replyTo,
				replyTo,
				limit,
			);
		}
		return this.l(
			"room_messages",
			"WHERE room_slug=? AND seq>? ORDER BY seq ASC LIMIT ?",
			roomSlug,
			afterSeq,
			limit,
		);
	}

	setRoomMessageLabels(
		id: string,
		labels: Record<string, string>,
	): RoomMessageInfo | null {
		if (
			!this.u(
				"room_messages",
				"labels_json=?",
				"id=?",
				JSON.stringify(labels),
				id,
			)
		)
			return null;
		const msg = this.getRoomMessage(id);
		if (msg) this.touchRoom(msg.roomSlug);
		return msg;
	}

	listRoomMessages(
		roomSlug: string,
		opts?: {
			sinceSeq?: number;
			beforeSeq?: number;
			limit?: number;
			pinnedOnly?: boolean;
			notFromId?: string;
		},
	): RoomMessageInfo[] {
		const conds: [unknown, string, SqlParam?][] = [
			[true, "room_slug=?", roomSlug],
			[opts?.sinceSeq !== undefined, "seq>?", opts?.sinceSeq],
			[opts?.beforeSeq !== undefined, "seq<?", opts?.beforeSeq],
			[opts?.pinnedOnly, "pinned=1"],
			[opts?.notFromId !== undefined, "from_id<>?", opts?.notFromId],
		];
		const active = conds.filter(([ok]) => ok);
		const forward =
			opts?.sinceSeq !== undefined && opts.beforeSeq === undefined;
		const t = `WHERE ${active.map((c) => c[1]).join(" AND ")} ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`;
		const args = active.flatMap((c) => (c.length > 2 ? [c[2]!] : []));
		const rows = this.l("room_messages", t, ...args, opts?.limit ?? 100);
		return forward ? rows : rows.reverse();
	}
	getRoomMessage(id: string) {
		return this.g("room_messages", "id=?", id);
	}
	setRoomMessagePinned(id: string, pinned: boolean): RoomMessageInfo | null {
		if (!this.u("room_messages", "pinned=?", "id=?", pinned ? 1 : 0, id))
			return null;
		const msg = this.getRoomMessage(id);
		if (msg) this.touchRoom(msg.roomSlug);
		return msg;
	}
	roomCounts(roomSlug: string) {
		const m = this.one(
			"SELECT COUNT(*) AS n FROM room_members WHERE room_slug=?",
			roomSlug,
		);
		const q =
			"SELECT COUNT(*) AS n, COALESCE(SUM(pinned),0) AS p FROM room_messages WHERE room_slug=?";
		const c = this.one(q, roomSlug);
		return {
			memberCount: num(m?.n ?? 0),
			messageCount: num(c?.n ?? 0),
			pinnedCount: num(c?.p ?? 0),
			latestMessage: this.listRoomMessages(roomSlug, { limit: 1 })[0] ?? null,
		};
	}

	private touchLane(slug: string, now: number) {
		this.u("lanes", "updated_at=?", "slug=?", now, slug);
	}
	createLane(
		input: Pick<
			LaneSummary,
			"slug" | "title" | "goal" | "roomSlug" | "createdBy"
		> & { now: number },
	): LaneSummary {
		const now = input.now;
		this.putT("lanes", { ...input, createdAt: now, updatedAt: now });
		return this.getLane(input.slug)!;
	}
	getLane(slug: string): LaneSummary | null {
		const l = this.g("lanes", "slug=?", slug);
		return l ? { ...l, counts: this.laneCounts(slug) } : null;
	}
	listLanes(opts: { includeArchived?: boolean } = {}): LaneSummary[] {
		const tail = `${opts.includeArchived ? "" : "WHERE archived_at IS NULL "}ORDER BY updated_at DESC`;
		return this.l("lanes", tail).map((l) => ({
			...l,
			counts: this.laneCounts(l.slug),
		}));
	}
	private laneCounts(slug: string): LaneSummary["counts"] {
		const c: LaneSummary["counts"] = {
			total: 0,
			pending: 0,
			claimed: 0,
			blocked: 0,
			done: 0,
			failed: 0,
			cancelled: 0,
		};
		const q =
			"SELECT status, COUNT(*) AS n FROM lane_tasks WHERE lane_slug=? GROUP BY status";
		for (const r of this.all(q, slug)) {
			const n = num(r.n ?? 0);
			const st = str(r.status) as LaneTaskStatus;
			if (st in c) c[st] = n;
			if (st !== "cancelled") c.total += n;
		}
		return c;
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
		> & {
			labels?: Record<string, string>;
			createdBy?: string | null;
			roomThreadId?: string | null;
			now: number;
		},
	): LaneTaskInfo {
		const now = input.now;
		this.putT("lane_tasks", {
			...input,
			labels: input.labels ?? {},
			createdBy: input.createdBy ?? null,
			roomThreadId: input.roomThreadId ?? null,
			createdAt: now,
			updatedAt: now,
		});
		this.touchLane(input.laneSlug, now);
		return this.getLaneTask(input.id)!;
	}
	getLaneTask(id: string) {
		return this.g("lane_tasks", "id=?", id);
	}
	getLaneTaskByHitl(hitlId: string) {
		return this.g("lane_tasks", "hitl_id=?", hitlId);
	}
	getLaneTaskWithAuth(id: string): {
		task: LaneTaskInfo;
		claimTokenHash: string | null;
	} | null {
		const row = this.one("SELECT * FROM lane_tasks WHERE id=?", id);
		if (!row) return null;
		return {
			task: toLaneTask(row),
			claimTokenHash: optStr(row.claim_token_hash),
		};
	}
	setLaneTaskRoomThread(id: string, roomThreadId: string, now: number) {
		this.lt("room_thread_id=?,updated_at=?", "id=?", roomThreadId, now, id);
		return this.getLaneTask(id);
	}
	listLaneTasks(laneSlug: string) {
		const t =
			"WHERE lane_slug=? ORDER BY priority DESC, created_at ASC, id ASC";
		return this.l("lane_tasks", t, laneSlug);
	}
	listClaimedLaneTasks(laneSlug?: string) {
		const w = `WHERE ${laneSlug ? "lane_slug=? AND " : ""}status='claimed'`;
		return this.l("lane_tasks", w, ...(laneSlug ? [laneSlug] : []));
	}

	reclaimTasksForOwner(
		ownerId: string,
		now: number,
		reason = "owner disconnected",
	) {
		if (this.closed) return [];
		const q =
			"SELECT id, lane_slug, title, owner_name, attempts, max_attempts FROM lane_tasks WHERE status='claimed' AND owner_id=?";
		return this.transaction(() =>
			this.all(q, ownerId).map((r) => {
				const id = str(r.id);
				const laneSlug = str(r.lane_slug);
				const ownerName = optStr(r.owner_name);
				const status = laneTransition("claimed", {
					type: "reclaim",
					attemptsLeft: num(r.attempts) < num(r.max_attempts),
				})!;
				const err = `reclaimed: ${ownerName ?? ownerId} ${reason}`;
				this.lt(
					`status=?,${CLAIM_CLEAR},error=?,updated_at=?`,
					"id=? AND status='claimed'",
					status,
					err,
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
		const q = `SELECT id, lane_slug, attempts, max_attempts FROM lane_tasks WHERE ${laneSlug ? "lane_slug=? AND " : ""}status='claimed' AND lease_until IS NOT NULL AND lease_until<=?`;
		this.transaction(() => {
			for (const r of this.all(q, ...(laneSlug ? [laneSlug] : []), now)) {
				const id = str(r.id);
				const next = laneTransition("claimed", {
					type: "reclaim",
					attemptsLeft: num(r.attempts) < num(r.max_attempts),
				})!;
				const requeue = next === "pending";
				const err = requeue
					? "error"
					: "COALESCE(error, 'lease expired after max attempts')";
				this.lt(
					`status=?,${CLAIM_CLEAR},error=${err},updated_at=?`,
					"id=? AND status='claimed'",
					next,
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
		claimTokenHash?: string | null;
		label?: Record<string, string>;
		from?: string[];
	}): LaneTaskInfo | null {
		this.reclaimExpiredLaneTasks(input.now, input.laneSlug);
		return this.transaction(() => {
			const doneQ =
				"SELECT id FROM lane_tasks WHERE lane_slug=? AND status='done'";
			const done = new Set(
				this.all(doneQ, input.laneSlug).map((r) => str(r.id)),
			);
			const labelFilter =
				input.label && Object.keys(input.label).length > 0
					? Object.entries(input.label)
					: null;
			const fromFilter =
				input.from && input.from.length > 0 ? new Set(input.from) : null;
			const readyQ =
				"SELECT * FROM lane_tasks WHERE lane_slug=? AND status='pending' ORDER BY priority DESC, created_at ASC, id ASC";
			const ready = this.all(readyQ, input.laneSlug).find((r) => {
				if (!jsonArr(r.deps).every((d) => done.has(d))) return false;
				if (labelFilter) {
					const labels = parseJsonObject(r.labels) ?? {};
					if (!labelFilter.every(([k, v]) => labels[k] === v)) return false;
				}
				if (fromFilter) {
					const createdBy = optStr(r.created_by);
					if (
						!createdBy ||
						(createdBy !== input.ownerId && !fromFilter.has(createdBy))
					)
						return false;
				}
				return true;
			});
			if (!ready) return null;
			const id = str(ready.id);
			const next = laneTransition("pending", { type: "claim" })!;
			const s =
				"status=?,owner_id=?,owner_name=?,lease_until=?,attempts=attempts+1,claim_epoch=claim_epoch+1,claim_token_hash=?,updated_at=?";
			const ok = this.lt(
				s,
				"id=? AND status='pending'",
				next,
				input.ownerId,
				input.ownerName,
				input.now + input.leaseMs,
				input.claimTokenHash ?? null,
				input.now,
				id,
			);
			this.touchLane(input.laneSlug, input.now);
			return ok ? this.getLaneTask(id) : null;
		});
	}
	/**
	 * `laneTransition` decides the next status. The WHERE clause confirms that no
	 * other process changed the task after it was read.
	 */
	private moveLaneTask(
		id: string,
		now: number,
		event: (t: LaneTaskInfo) => LaneTaskEvent,
		set: (t: LaneTaskInfo, next: LaneTaskStatus) => [string, ...SqlParam[]],
	): LaneTaskInfo | null {
		const t = this.getLaneTask(id);
		const next = t && laneTransition(t.status, event(t));
		if (!next) return null;
		const [columns, ...values] = set(t, next);
		const moved = this.lt(
			`status=?,${columns},updated_at=?`,
			"id=? AND status=?",
			next,
			...values,
			now,
			id,
			t.status,
		);
		if (!moved) return null;
		this.touchLane(t.laneSlug, now);
		return this.getLaneTask(id);
	}
	heartbeatLaneTask(id: string, leaseUntil: number, now: number) {
		const w = "id=? AND status='claimed'";
		return this.lt("lease_until=?,updated_at=?", w, leaseUntil, now, id)
			? this.getLaneTask(id)
			: null;
	}
	completeLaneTask(id: string, result: string | null, now: number) {
		return this.moveLaneTask(
			id,
			now,
			() => ({ type: "complete" }),
			() => [
				"lease_until=NULL,claim_token_hash=NULL,result=?,error=NULL",
				result,
			],
		);
	}
	failLaneTask(id: string, error: string | null, now: number) {
		return this.moveLaneTask(
			id,
			now,
			(t) => ({ type: "fail", attemptsLeft: t.attempts < t.maxAttempts }),
			(t, next) => [
				"owner_id=?,owner_name=?,lease_until=NULL,claim_token_hash=NULL,error=?",
				next === "pending" ? null : t.ownerId,
				next === "pending" ? null : t.ownerName,
				error,
			],
		);
	}
	releaseLaneTask(id: string, now: number) {
		return this.moveLaneTask(
			id,
			now,
			() => ({ type: "release" }),
			() => [`${CLAIM_CLEAR},attempts=MAX(attempts-1,0)`],
		);
	}
	blockLaneTask(
		id: string,
		opts: {
			kind: LaneBlockedKind;
			reason: string;
			hitlId?: string | null;
			now: number;
		},
	) {
		return this.moveLaneTask(
			id,
			opts.now,
			() => ({ type: "block" }),
			() => [
				`${CLAIM_CLEAR},blocked_kind=?,blocked_reason=?,hitl_id=COALESCE(?,hitl_id)`,
				opts.kind,
				opts.reason,
				opts.hitlId ?? null,
			],
		);
	}
	unblockLaneTask(id: string, now: number) {
		return this.moveLaneTask(
			id,
			now,
			() => ({ type: "unblock" }),
			() => [`${CLAIM_CLEAR},blocked_kind=NULL,blocked_reason=NULL`],
		);
	}
	reopenLaneTask(id: string, now: number) {
		return this.restartLaneTask(id, now, { type: "reopen" });
	}
	requeueLaneTask(id: string, now: number) {
		return this.restartLaneTask(id, now, { type: "requeue" });
	}
	private restartLaneTask(id: string, now: number, event: LaneTaskEvent) {
		return this.moveLaneTask(
			id,
			now,
			() => event,
			() => [
				`${CLAIM_CLEAR},attempts=0,error=NULL,blocked_kind=NULL,blocked_reason=NULL`,
			],
		);
	}
	cancelLaneTask(id: string, now: number) {
		return this.moveLaneTask(
			id,
			now,
			() => ({ type: "cancel" }),
			() => ["lease_until=NULL,claim_token_hash=NULL"],
		);
	}

	createWatcher(input: {
		id: string;
		name: string;
		filter: WatcherFilter;
		target: string;
		prompt: string;
		cooldownSec: number;
		status?: WatcherStatus;
		createdBy?: string | null;
		now: number;
	}): WatcherInfo {
		this.run(
			`INSERT INTO watchers (id, name, event_filter, target, prompt, cooldown_sec, status, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			input.id,
			input.name,
			JSON.stringify(input.filter),
			input.target,
			input.prompt,
			input.cooldownSec,
			input.status ?? "active",
			input.createdBy ?? null,
			input.now,
			input.now,
		);
		return this.getWatcher(input.id)!;
	}
	getWatcher(id: string): WatcherInfo | null {
		return this.mapOne("SELECT * FROM watchers WHERE id=?", toWatcher, id);
	}
	listWatchers(status?: WatcherStatus): WatcherInfo[] {
		if (status) {
			return this.mapAll(
				"SELECT * FROM watchers WHERE status=? ORDER BY created_at DESC, id ASC",
				toWatcher,
				status,
			);
		}
		return this.mapAll(
			"SELECT * FROM watchers ORDER BY created_at DESC, id ASC",
			toWatcher,
		);
	}
	updateWatcher(
		id: string,
		patch: Partial<{
			name: string;
			filter: WatcherFilter;
			target: string;
			prompt: string;
			cooldownSec: number;
			status: WatcherStatus;
			lastFiredAt: number | null;
			lastStatus: WatcherRunStatus | null;
			lastError: string | null;
		}>,
		now: number,
	): WatcherInfo | null {
		const cur = this.getWatcher(id);
		if (!cur) return null;
		this.run(
			`UPDATE watchers SET name=?, event_filter=?, target=?, prompt=?, cooldown_sec=?, status=?, last_fired_at=?, last_status=?, last_error=?, updated_at=? WHERE id=?`,
			patch.name ?? cur.name,
			JSON.stringify(patch.filter ?? cur.filter),
			patch.target ?? cur.target,
			patch.prompt ?? cur.prompt,
			patch.cooldownSec ?? cur.cooldownSec,
			patch.status ?? cur.status,
			patch.lastFiredAt !== undefined ? patch.lastFiredAt : cur.lastFiredAt,
			patch.lastStatus !== undefined ? patch.lastStatus : cur.lastStatus,
			patch.lastError !== undefined ? patch.lastError : cur.lastError,
			now,
			id,
		);
		return this.getWatcher(id);
	}
	deleteWatcher(id: string): boolean {
		return this.del("watchers", "id=?", id);
	}
	recordWatcherRun(input: {
		id: string;
		watcherId: string;
		threadKey: string;
		eventKey: string;
		attempts: number;
		status: WatcherRunStatus;
		detail: string | null;
		startedAt: number;
		finishedAt: number | null;
	}): WatcherRunInfo {
		this.run(
			`INSERT INTO watcher_runs (id, watcher_id, thread_key, event_key, attempts, status, detail, started_at, finished_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			input.id,
			input.watcherId,
			input.threadKey,
			input.eventKey,
			input.attempts,
			input.status,
			input.detail,
			input.startedAt,
			input.finishedAt,
		);
		return this.mapOne(
			"SELECT * FROM watcher_runs WHERE id=?",
			toWatcherRun,
			input.id,
		)!;
	}
	finishWatcherRun(
		id: string,
		attempts: number,
		status: WatcherRunStatus,
		detail: string | null,
		finishedAt: number | null,
	): void {
		this.run(
			"UPDATE watcher_runs SET attempts=?, status=?, detail=?, finished_at=? WHERE id=?",
			attempts,
			status,
			detail,
			finishedAt,
			id,
		);
	}
	closeOpenWatcherRuns(detail: string, now: number) {
		this.run(
			"UPDATE watcher_runs SET status='failed', detail=COALESCE(detail, ?), finished_at=? WHERE finished_at IS NULL",
			detail,
			now,
		);
	}
	listWatcherRuns(watcherId: string, limit = 25): WatcherRunInfo[] {
		return this.mapAll(
			"SELECT * FROM watcher_runs WHERE watcher_id=? ORDER BY started_at DESC, id DESC LIMIT ?",
			toWatcherRun,
			watcherId,
			limit,
		);
	}

	getInboxState(actorId: string, targetKey: string): InboxEntryState | null {
		return this.mapOne(
			"SELECT * FROM inbox_state WHERE actor_id=? AND target_key=?",
			toInboxEntryState,
			actorId,
			targetKey,
		);
	}
	listInboxState(actorId: string): InboxEntryState[] {
		return this.mapAll(
			"SELECT * FROM inbox_state WHERE actor_id=? ORDER BY updated_at DESC, target_key ASC",
			toInboxEntryState,
			actorId,
		);
	}
	upsertInboxState(
		actorId: string,
		targetKey: string,
		patch: Partial<{
			following: boolean | null;
			unreadFrom: string | null;
			snoozedUntil: number | null;
		}>,
		now: number,
	): InboxEntryState {
		const cur = this.getInboxState(actorId, targetKey);
		const following =
			patch.following !== undefined
				? patch.following
				: (cur?.following ?? null);
		const unreadFrom =
			patch.unreadFrom !== undefined
				? patch.unreadFrom
				: (cur?.unreadFrom ?? null);
		const snoozedUntil =
			patch.snoozedUntil !== undefined
				? patch.snoozedUntil
				: (cur?.snoozedUntil ?? null);
		this.run(
			`INSERT INTO inbox_state (actor_id, target_key, following, unread_from, snoozed_until, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(actor_id, target_key) DO UPDATE SET
			   following=excluded.following,
			   unread_from=excluded.unread_from,
			   snoozed_until=excluded.snoozed_until,
			   updated_at=excluded.updated_at`,
			actorId,
			targetKey,
			following === null ? null : following ? 1 : 0,
			unreadFrom,
			snoozedUntil,
			now,
		);
		return this.getInboxState(actorId, targetKey)!;
	}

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
		const now = input.now;
		this.putT("schedules", { ...input, createdAt: now, updatedAt: now });
		return this.getSchedule(input.id)!;
	}
	getSchedule(id: string) {
		return this.g("schedules", "id=?", id);
	}
	listSchedules() {
		return this.l("schedules", "ORDER BY created_at DESC, id ASC");
	}
	listDueSchedules(now: number) {
		const t =
			"WHERE status='active' AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at ASC";
		return this.l("schedules", t, now);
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
		const spec =
			"name expr intervalSec target prompt skipIfBusy:bool status nextRunAt lastRunAt lastStatus lastError updatedAt";
		this.patchFrom(
			"schedules",
			{ ...cur },
			{ ...patch, updatedAt: now },
			spec,
			"id=?",
			id,
		);
		return this.getSchedule(id);
	}
	deleteSchedule(id: string) {
		return this.del("schedules", "id=?", id);
	}
	recordScheduleRun(input: ScheduleRunInfo): ScheduleRunInfo {
		this.putT("schedule_runs", { ...input });
		return { ...input };
	}
	listScheduleRuns(scheduleId: string, limit = 25) {
		return this.l(
			"schedule_runs",
			"WHERE schedule_id=? ORDER BY started_at DESC LIMIT ?",
			scheduleId,
			limit,
		);
	}

	recordWorkflowRun(input: WorkflowRunInfo): WorkflowRunInfo {
		this.putT("workflow_runs", { ...input });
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
		const cur = this.g("workflow_runs", "id=?", id);
		if (!cur) return null;
		this.patchFrom(
			"workflow_runs",
			{ ...cur },
			patch,
			"status exitCode stdout stderr finishedAt",
			"id=?",
			id,
		);
		return this.g("workflow_runs", "id=?", id);
	}
	closeOpenWorkflowRuns(detail: string, now: number) {
		this.run(
			"UPDATE workflow_runs SET status='error', stderr=?, finished_at=? WHERE status='running'",
			detail,
			now,
		);
	}
	listWorkflowRuns(name?: string, limit = 25) {
		const t = `${name ? "WHERE name=? " : ""}ORDER BY started_at DESC LIMIT ?`;
		return this.l("workflow_runs", t, ...(name ? [name] : []), limit);
	}

	createHitlRequest(
		input: Omit<HitlRequestInfo, "status" | "answer" | "answeredAt">,
	): HitlRequestInfo {
		this.writes++;
		this.putT("hitl_requests", { ...input });
		return this.getHitlRequest(input.id)!;
	}
	getHitlRequest(id: string) {
		return this.g("hitl_requests", "id=?", id);
	}
	getHitlByMessage(messageId: string) {
		return this.g("hitl_requests", "message_id=?", messageId);
	}
	listHitlRequests(
		opts: { status?: HitlStatus; agentId?: string; limit?: number } = {},
	) {
		const conds: [string, SqlParam][] = [];
		if (opts.status) conds.push(["status=?", opts.status]);
		if (opts.agentId) conds.push(["agent_id=?", opts.agentId]);
		const tail = `${conds.length ? `WHERE ${conds.map((c) => c[0]).join(" AND ")} ` : ""}ORDER BY created_at DESC LIMIT ?`;
		const lim = Math.min(Math.max(opts.limit ?? 100, 1), 500);
		return this.l("hitl_requests", tail, ...conds.map((c) => c[1]), lim);
	}
	latestPendingHitlForAgent(agentId: string) {
		return this.g(
			"hitl_requests",
			"agent_id=? AND status='pending' ORDER BY created_at DESC",
			agentId,
		);
	}
	resolveHitlRequest(
		id: string,
		status: Exclude<HitlStatus, "pending">,
		answer: HitlAnswer | null,
		answeredAt: number,
	): HitlRequestInfo | null {
		const ans = answer ? JSON.stringify(answer) : null;
		const s = "status=?,answer_json=?,answered_at=?";
		if (
			!this.u(
				"hitl_requests",
				s,
				"id=? AND status='pending'",
				status,
				ans,
				answeredAt,
				id,
			)
		)
			return null;
		this.writes++;
		return this.getHitlRequest(id);
	}
	listCommandRules() {
		return this.l("command_rules", "ORDER BY created_at ASC, id ASC");
	}
	upsertCommandRule(rule: CommandRule): CommandRule {
		this.writes++;
		const u = "pattern match=match_type action reason enabled updatedAt";
		this.putT("command_rules", { ...rule }, { conflict: "id", update: u });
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
		return this.del("command_rules", "id=?", id);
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
