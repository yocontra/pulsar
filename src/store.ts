import { randomUUID } from "node:crypto";
import { chmod } from "node:fs/promises";
import type {
	DatabaseSync as DatabaseSyncType,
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
	CommandRuleAction,
	CommandRuleMatch,
	HitlAnswer,
	HitlKind,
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
	RoomRole,
	ScheduleInfo,
	ScheduleKind,
	ScheduleRunInfo,
	ScheduleRunStatus,
	ScheduleStatus,
	WorkflowRunInfo,
} from "./http/wire.ts";
import { daemonLog } from "./log.ts";
import type { OutgoingPreview } from "./service/outgoing-previews.ts";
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
const PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA busy_timeout = 2000;
PRAGMA foreign_keys = ON;
`;

/**
 * Schema version 1: the 1.x tables. A database with these tables and
 * `user_version` 0 (every 1.x install) is version 1.
 */
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS messages (
	id TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL,
	from_id TEXT NOT NULL,
	from_name TEXT NOT NULL,
	to_spec TEXT NOT NULL,
	body TEXT NOT NULL,
	priority TEXT NOT NULL,
	reply_to TEXT,
	expect_reply INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
CREATE TABLE IF NOT EXISTS receipts (
	message_id TEXT NOT NULL,
	agent_id TEXT NOT NULL,
	agent_name TEXT NOT NULL,
	state TEXT NOT NULL,
	via TEXT,
	detail TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (message_id, agent_id)
);
CREATE INDEX IF NOT EXISTS receipts_agent ON receipts(agent_id, state);
CREATE TABLE IF NOT EXISTS identities (
	agent_id TEXT PRIMARY KEY,
	name TEXT,
	tags TEXT NOT NULL DEFAULT '[]',
	summary TEXT,
	inbound TEXT,
	updated_at INTEGER NOT NULL
);
`;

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

/** True when `table` has `column` (for ensure steps before an ALTER TABLE). */
function hasColumn(db: DatabaseSyncType, table: string, column: string) {
	return (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some(
		(c) => c.name === column,
	);
}

/**
 * Migrations by `PRAGMA user_version`: entry i takes the schema from version
 * i + 1 to i + 2. Additive only (new tables, new columns with defaults), so
 * an older pulsar can still open a newer database.
 */
export const MIGRATIONS: MigrationStep[] = [
	// 2: machine id, message origin, and the tables the pool uses.
	`
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
ALTER TABLE messages ADD COLUMN origin_machine TEXT DEFAULT NULL;
ALTER TABLE messages ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0;
UPDATE messages SET received_at = created_at;
CREATE TABLE IF NOT EXISTS outbox (
	peer_machine TEXT NOT NULL,
	message_id TEXT NOT NULL,
	target_ids TEXT NOT NULL DEFAULT '[]',
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	PRIMARY KEY (peer_machine, message_id)
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(next_attempt_at);
CREATE TABLE IF NOT EXISTS peers (
	machine_id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	node TEXT,
	dns_name TEXT,
	allowed INTEGER NOT NULL DEFAULT 0,
	pulsar_version TEXT,
	fed_protocol TEXT,
	last_seen INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS passkeys (
	credential_id TEXT PRIMARY KEY,
	public_key BLOB NOT NULL,
	login TEXT NOT NULL,
	rp_id TEXT NOT NULL,
	sign_count INTEGER NOT NULL DEFAULT 0,
	transports TEXT NOT NULL DEFAULT '[]',
	label TEXT,
	created_at INTEGER NOT NULL,
	last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS approvals (
	id TEXT PRIMARY KEY,
	agent_id TEXT NOT NULL,
	tool TEXT NOT NULL,
	input TEXT NOT NULL,
	input_hash TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending',
	decision TEXT,
	note TEXT,
	decided_by TEXT,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS approvals_state ON approvals(state, expires_at);
CREATE TABLE IF NOT EXISTS audit (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	principal TEXT NOT NULL,
	op TEXT NOT NULL,
	target TEXT,
	detail TEXT,
	ok INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
`,
	// 3: federation state that must survive a restart: who sent each outbox
	// message, and the copies peers delivered here whose receipts go back.
	{
		ensure: (db) => {
			if (!hasColumn(db, "outbox", "sender"))
				db.exec("ALTER TABLE outbox ADD COLUMN sender TEXT DEFAULT NULL");
			// The port a peer's app serves on, bound at first link (exact WebAuthn origin).
			if (!hasColumn(db, "peers", "port"))
				db.exec("ALTER TABLE peers ADD COLUMN port INTEGER DEFAULT NULL");
			db.exec(`
CREATE TABLE IF NOT EXISTS fed_tracking (
	message_id TEXT PRIMARY KEY,
	machine_id TEXT NOT NULL,
	targets TEXT NOT NULL DEFAULT '[]',
	sig TEXT NOT NULL DEFAULT '',
	until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fed_tracking_until ON fed_tracking(until);
CREATE TABLE IF NOT EXISTS pool_members (
	node_id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	login TEXT,
	verdict TEXT NOT NULL,
	at INTEGER NOT NULL
);
`);
		},
	},
	// 4: what an approval card shows and how a prompt ended; Web Push
	// subscriptions. An ensure step, so it holds in any merge order.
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
				if (!hasColumn(db, "approvals", col))
					db.exec(`ALTER TABLE approvals ADD COLUMN ${col} TEXT DEFAULT NULL`);
			// Subscriptions made from a passkey session are never evicted.
			const pushCol = () =>
				hasColumn(db, "push_subscriptions", "passkey_session") ||
				db.exec(
					"ALTER TABLE push_subscriptions ADD COLUMN passkey_session INTEGER NOT NULL DEFAULT 0",
				);
			db.exec(`
CREATE INDEX IF NOT EXISTS approvals_agent ON approvals(agent_id, state);
CREATE TABLE IF NOT EXISTS push_subscriptions (
	endpoint TEXT PRIMARY KEY,
	p256dh TEXT NOT NULL,
	auth TEXT NOT NULL,
	login TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	last_ok_at INTEGER,
	failures INTEGER NOT NULL DEFAULT 0
);
`);
			pushCol();
		},
	},
	// 5: hot reads: full inboxes (queued receipts per agent, on every view
	// tick) and replies to a message (receipt topics). An ensure step, so a
	// database that reached 5 from another branch still gets them.
	{
		ensure: (db) =>
			db.exec(`
CREATE INDEX IF NOT EXISTS receipts_queued ON receipts(agent_id) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to);
`),
	},
	// 6: durable delivery (docs/delivery.md): attempts, due times and the
	// session a tracked message reached. Additive columns, added only when
	// missing, so an older pulsar still opens the database.
	{
		ensure: (db) => {
			const add = (table: string, column: string, type: string) => {
				if (!hasColumn(db, table, column))
					db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
			};
			add("messages", "tracked", "INTEGER NOT NULL DEFAULT 0");
			add("receipts", "attempt", "INTEGER NOT NULL DEFAULT 1");
			add("receipts", "due_at", "INTEGER DEFAULT NULL");
			add("receipts", "delivered_gen", "TEXT DEFAULT NULL");
			add("receipts", "acked_at", "INTEGER DEFAULT NULL");
			add("receipts", "result", "TEXT DEFAULT NULL");
			add("receipts", "resume_key", "TEXT DEFAULT NULL");
			db.exec(`
CREATE INDEX IF NOT EXISTS receipts_due ON receipts(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS receipts_resume ON receipts(resume_key) WHERE resume_key IS NOT NULL;
`);
		},
	},
	// 7: interactions: what a relayed prompt asks
	// (kind, typed prompt) and the app's typed answer. Additive, ensure-style.
	{
		ensure: (db) => {
			for (const col of ["kind", "prompt", "answer", "source"])
				if (!hasColumn(db, "approvals", col))
					db.exec(`ALTER TABLE approvals ADD COLUMN ${col} TEXT DEFAULT NULL`);
		},
	},
	// 8: token usage read from harness session files (src/usage): tokens per
	// UTC hour, harness, model, folder and session; each file's read offset
	// and parser state; provider message ids already counted.
	{
		ensure: (db) =>
			db.exec(`
CREATE TABLE IF NOT EXISTS usage_hourly (
	hour INTEGER NOT NULL,
	harness TEXT NOT NULL,
	model TEXT NOT NULL,
	project TEXT NOT NULL,
	session TEXT NOT NULL,
	input INTEGER NOT NULL DEFAULT 0,
	cache_read INTEGER NOT NULL DEFAULT 0,
	cache_write_5m INTEGER NOT NULL DEFAULT 0,
	cache_write_1h INTEGER NOT NULL DEFAULT 0,
	output INTEGER NOT NULL DEFAULT 0,
	records INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (hour, harness, model, project, session)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_hourly_session ON usage_hourly(harness, session);
CREATE TABLE IF NOT EXISTS usage_files (
	path TEXT PRIMARY KEY,
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	offset INTEGER NOT NULL DEFAULT 0,
	size INTEGER NOT NULL DEFAULT 0,
	mtime INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL DEFAULT '{}',
	model TEXT,
	context_used INTEGER,
	context_window INTEGER,
	last_at INTEGER
);
CREATE INDEX IF NOT EXISTS usage_files_session ON usage_files(harness, session);
CREATE TABLE IF NOT EXISTS usage_seen (
	key INTEGER PRIMARY KEY,
	at INTEGER NOT NULL
);
`),
	},
	// 9: finish and fail notifications: what each push subscription wants
	// (`turns`: NULL until the browser chooses a mode; `in_app`), and the
	// agents the operator recently started, messaged or opened; `previews`
	// (names and text in notifications, default on). Additive, ensure-style.
	{
		ensure: (db) => {
			if (!hasColumn(db, "push_subscriptions", "turns")) {
				db.exec(
					"ALTER TABLE push_subscriptions ADD COLUMN turns TEXT DEFAULT NULL",
				);
			}
			if (!hasColumn(db, "push_subscriptions", "in_app"))
				db.exec(
					"ALTER TABLE push_subscriptions ADD COLUMN in_app INTEGER NOT NULL DEFAULT 1",
				);
			// "Show previews on the lock screen": names and text in notifications.
			if (!hasColumn(db, "push_subscriptions", "previews"))
				db.exec(
					"ALTER TABLE push_subscriptions ADD COLUMN previews INTEGER NOT NULL DEFAULT 1",
				);
			db.exec(`
CREATE TABLE IF NOT EXISTS agent_interest (
	agent_id TEXT PRIMARY KEY,
	at INTEGER NOT NULL
);
`);
		},
	},
	// 10: message search (src/search): transcript text worth finding, redacted,
	// and where each agent's backfill stopped. Plain tables only: the FTS5
	// table is made on open when the runtime has FTS5 (src/search/index.ts).
	{
		ensure: (db) =>
			db.exec(`
CREATE TABLE IF NOT EXISTS search_docs (
	id INTEGER PRIMARY KEY,
	agent_id TEXT NOT NULL,
	event_id TEXT NOT NULL,
	ts INTEGER NOT NULL,
	role TEXT NOT NULL,
	sender TEXT,
	text TEXT NOT NULL,
	cursor TEXT,
	UNIQUE (agent_id, event_id)
);
CREATE INDEX IF NOT EXISTS search_docs_ts ON search_docs(ts);
CREATE TABLE IF NOT EXISTS search_state (
	agent_id TEXT PRIMARY KEY,
	path TEXT,
	top INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);
`),
	},
	// 11: the device that proved an app decision ("Mac (workstation)"),
	// from the request's Tailscale node. `decided_device` held the passkey's
	// label, which names the device it was registered on, not the one that
	// used it (a synced passkey). Rows without it show no device.
	{
		ensure: (db) => {
			if (!hasColumn(db, "approvals", "decided_on"))
				db.exec(
					"ALTER TABLE approvals ADD COLUMN decided_on TEXT DEFAULT NULL",
				);
		},
	},
	{
		ensure: (db) =>
			db.exec(
				"CREATE TABLE IF NOT EXISTS session_history (id TEXT PRIMARY KEY, binding TEXT NOT NULL)",
			),
	},
	{
		ensure: (db) =>
			db.exec(`
CREATE TABLE IF NOT EXISTS usage_native_responses (
	session TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL,
	model TEXT NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL,
	cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
	PRIMARY KEY(session,response)
);
CREATE INDEX IF NOT EXISTS usage_native_owner ON usage_native_responses(response,at,session);
`),
	},
	{
		ensure: (db) =>
			db.exec(`CREATE TABLE IF NOT EXISTS usage_claude_adjusted (
				key INTEGER PRIMARY KEY, at INTEGER NOT NULL
			)`),
	},
	{
		ensure: (db) => {
			if (!hasColumn(db, "messages", "image_refs"))
				db.exec("ALTER TABLE messages ADD COLUMN image_refs TEXT");
			db.exec(
				"CREATE TABLE IF NOT EXISTS uploaded_images (id TEXT PRIMARY KEY, login TEXT NOT NULL, agent TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, expires INTEGER NOT NULL)",
			);
		},
	},
	// Existing archive links retain the last short name shown for each session.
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
	// A pi/OMP resume key addresses archived history. The live extension's name
	// belongs to its PID. Schema 16 could import both as competing agents.
	`
	CREATE TEMP TABLE imported_name_aliases AS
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
	DROP TABLE imported_name_aliases;
	`,
	// ACP may report cache writes without a provider TTL.
	{
		ensure: (db) => {
			if (!hasColumn(db, "usage_hourly", "cache_write_unspecified"))
				db.exec(
					"ALTER TABLE usage_hourly ADD COLUMN cache_write_unspecified INTEGER NOT NULL DEFAULT 0",
				);
		},
	},
	{
		ensure: (db) => {
			if (!hasColumn(db, "usage_hourly", "input_unspecified"))
				db.exec(
					"ALTER TABLE usage_hourly ADD COLUMN input_unspecified INTEGER NOT NULL DEFAULT 0",
				);
		},
	},
	// Only requests that qualify for a published context tier need a receipt.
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
	{
		ensure: (db) => {
			if (!hasColumn(db, "search_state", "poll"))
				db.exec("ALTER TABLE search_state ADD COLUMN poll TEXT");
		},
	},
	{
		ensure: (db) => {
			for (const [column, affinity] of [
				["provider_thread", "TEXT"],
				["provider_input", "TEXT"],
				["provider_check_at", "INTEGER"],
			] as const)
				if (!hasColumn(db, "receipts", column))
					db.exec(`ALTER TABLE receipts ADD COLUMN ${column} ${affinity}`);
			db.exec(
				`CREATE INDEX IF NOT EXISTS receipt_provider_checks ON receipts(provider_check_at) WHERE provider_check_at IS NOT NULL AND state IN ('sent','unknown');`,
			);
		},
	},
	`UPDATE receipts SET state = 'unknown', due_at = NULL WHERE state IN ('nacked','failed','refused') AND (
	  detail LIKE 'Delivery unknown:%'
	  OR detail LIKE 'Dirac did not confirm the whisper. Delivery is unknown.%'
	  OR detail = 'Pi could no longer confirm the message; delivery is unknown'
	);`,
	{
		ensure: (db) => {
			if (!hasColumn(db, "push_subscriptions", "command_approvals"))
				db.exec(
					"ALTER TABLE push_subscriptions ADD COLUMN command_approvals INTEGER NOT NULL DEFAULT 0",
				);
		},
	},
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
	{
		ensure: (db) => {
			if (!hasColumn(db, "approvals", "conversation_key"))
				db.exec("ALTER TABLE approvals ADD COLUMN conversation_key TEXT");
			if (!hasColumn(db, "messages", "origin_operator"))
				db.exec("ALTER TABLE messages ADD COLUMN origin_operator TEXT");
			if (!hasColumn(db, "messages", "reply_refs"))
				db.exec("ALTER TABLE messages ADD COLUMN reply_refs TEXT");
			if (!hasColumn(db, "receipts", "sharing_revoked"))
				db.exec(
					"ALTER TABLE receipts ADD COLUMN sharing_revoked INTEGER NOT NULL DEFAULT 0",
				);
			if (!hasColumn(db, "receipts", "reply_operator"))
				db.exec("ALTER TABLE receipts ADD COLUMN reply_operator TEXT");
			if (!hasColumn(db, "receipts", "reply_revision"))
				db.exec("ALTER TABLE receipts ADD COLUMN reply_revision INTEGER");
			if (!hasColumn(db, "receipts", "proof_required"))
				db.exec(
					"ALTER TABLE receipts ADD COLUMN proof_required INTEGER NOT NULL DEFAULT 0",
				);
		},
	},
	`CREATE TABLE IF NOT EXISTS session_sharing (
		session TEXT PRIMARY KEY, operator TEXT NOT NULL, shared INTEGER NOT NULL,
		revision INTEGER NOT NULL
	);`,
	{
		ensure: (db) => {
			if (!hasColumn(db, "receipts", "ordered_done"))
				db.exec(
					"ALTER TABLE receipts ADD COLUMN ordered_done INTEGER NOT NULL DEFAULT 0",
				);
		},
	},
	// Agent lineage (spawn/fork/handoff), soft-archive, profiles, and project prefs.
	{
		ensure: (db) => {
			db.exec(`
CREATE TABLE IF NOT EXISTS agent_lineage (
	agent_id TEXT PRIMARY KEY,
	parent_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_lineage_parent ON agent_lineage(parent_id);
CREATE TABLE IF NOT EXISTS agent_archives (
	agent_id TEXT PRIMARY KEY,
	archived_at INTEGER NOT NULL,
	archived_by TEXT
);
CREATE TABLE IF NOT EXISTS agent_profiles (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	harness TEXT,
	model TEXT,
	effort TEXT,
	mode TEXT,
	worktree INTEGER NOT NULL DEFAULT 0,
	copy_env INTEGER NOT NULL DEFAULT 1,
	tags TEXT NOT NULL DEFAULT '[]',
	prompt_prefix TEXT,
	setup_cmd TEXT,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_prefs (
	root TEXT PRIMARY KEY,
	default_profile_id TEXT,
	copy_env INTEGER NOT NULL DEFAULT 1,
	setup_cmd TEXT,
	updated_at INTEGER NOT NULL
);
`);
		},
	},
	// 31: hot indexes for message creation ordering and sender lookups.
	{
		ensure: (db) =>
			db.exec(`
CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS messages_from ON messages(from_id, created_at);
`),
	},
	// 32: turn checkpoints, commit attributions (`git why`), and rolling agent summaries.
	{
		ensure: (db) =>
			db.exec(`
CREATE TABLE IF NOT EXISTS turn_checkpoints (
	id TEXT PRIMARY KEY,
	agent_id TEXT NOT NULL,
	agent_name TEXT NOT NULL,
	cwd TEXT NOT NULL,
	repo_root TEXT NOT NULL,
	turn_id TEXT,
	event_id TEXT,
	label TEXT,
	ref TEXT NOT NULL UNIQUE,
	commit_sha TEXT NOT NULL,
	tree_sha TEXT NOT NULL,
	head_sha TEXT,
	files_changed INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turn_checkpoints_agent ON turn_checkpoints(agent_id, created_at DESC);
CREATE TABLE IF NOT EXISTS commit_attributions (
	sha TEXT PRIMARY KEY,
	repo_root TEXT NOT NULL,
	agent_id TEXT NOT NULL,
	agent_name TEXT NOT NULL,
	harness TEXT NOT NULL,
	machine TEXT NOT NULL,
	branch TEXT,
	turn_id TEXT,
	event_id TEXT,
	summary TEXT,
	recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS commit_attributions_agent ON commit_attributions(agent_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS commit_attributions_repo ON commit_attributions(repo_root, recorded_at DESC);
CREATE TABLE IF NOT EXISTS agent_summaries (
	agent_id TEXT PRIMARY KEY,
	summary TEXT NOT NULL,
	turn_id TEXT,
	updated_at INTEGER NOT NULL
);
`),
	},
	// 33: multi-agent bus rooms, swarm board members, and room messages.
	{
		ensure: (db) =>
			db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
	slug TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	goal TEXT,
	kind TEXT NOT NULL DEFAULT 'room',
	created_by TEXT NOT NULL,
	created_by_name TEXT NOT NULL,
	archived INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
	room_slug TEXT NOT NULL REFERENCES rooms(slug) ON DELETE CASCADE,
	member_id TEXT NOT NULL,
	member_name TEXT NOT NULL,
	role TEXT NOT NULL DEFAULT 'member',
	joined_at INTEGER NOT NULL,
	last_read_seq INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (room_slug, member_id)
);
CREATE INDEX IF NOT EXISTS room_members_member ON room_members(member_id);
CREATE TABLE IF NOT EXISTS room_messages (
	id TEXT PRIMARY KEY,
	room_slug TEXT NOT NULL REFERENCES rooms(slug) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	from_id TEXT NOT NULL,
	from_name TEXT NOT NULL,
	from_harness TEXT,
	from_kind TEXT NOT NULL DEFAULT 'agent',
	body TEXT NOT NULL,
	mentions_json TEXT NOT NULL DEFAULT '[]',
	reply_to TEXT,
	pinned INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS room_messages_slug_seq ON room_messages(room_slug, seq);
`),
	},
	// Bus task lanes, cron & heartbeat schedules, and workflow run logs.
	{
		ensure: (db) =>
			db.exec(`
CREATE TABLE IF NOT EXISTS lanes (
	slug TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	goal TEXT,
	room_slug TEXT,
	created_by TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS lane_tasks (
	id TEXT PRIMARY KEY,
	lane_slug TEXT NOT NULL REFERENCES lanes(slug) ON DELETE CASCADE,
	title TEXT NOT NULL,
	description TEXT,
	status TEXT NOT NULL DEFAULT 'pending',
	priority INTEGER NOT NULL DEFAULT 0,
	deps TEXT NOT NULL DEFAULT '[]',
	files TEXT NOT NULL DEFAULT '[]',
	owner_id TEXT,
	owner_name TEXT,
	lease_until INTEGER,
	attempts INTEGER NOT NULL DEFAULT 0,
	max_attempts INTEGER NOT NULL DEFAULT 3,
	result TEXT,
	error TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lane_tasks_claim ON lane_tasks(lane_slug, status, priority DESC, created_at ASC);
CREATE TABLE IF NOT EXISTS schedules (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	kind TEXT NOT NULL,
	expr TEXT,
	interval_sec INTEGER,
	target TEXT NOT NULL,
	prompt TEXT NOT NULL,
	skip_if_busy INTEGER NOT NULL DEFAULT 1,
	status TEXT NOT NULL DEFAULT 'active',
	next_run_at INTEGER,
	last_run_at INTEGER,
	last_status TEXT,
	last_error TEXT,
	created_by TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(status, next_run_at);
CREATE TABLE IF NOT EXISTS schedule_runs (
	id TEXT PRIMARY KEY,
	schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	status TEXT NOT NULL,
	detail TEXT
);
CREATE INDEX IF NOT EXISTS schedule_runs_sched ON schedule_runs(schedule_id, started_at DESC);
CREATE TABLE IF NOT EXISTS workflow_runs (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	args TEXT NOT NULL DEFAULT '{}',
	status TEXT NOT NULL,
	exit_code INTEGER,
	stdout TEXT NOT NULL DEFAULT '',
	stderr TEXT NOT NULL DEFAULT '',
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	triggered_by TEXT
);
CREATE INDEX IF NOT EXISTS workflow_runs_at ON workflow_runs(started_at DESC);
`),
	},
	// 35 (M7): Universal HITL payloads & command deny/confirm guardrails.
	{
		ensure: (db) => {
			if (!hasColumn(db, "messages", "payload_json"))
				db.exec("ALTER TABLE messages ADD COLUMN payload_json TEXT");
			db.exec(`
CREATE TABLE IF NOT EXISTS hitl_requests (
	id TEXT PRIMARY KEY,
	message_id TEXT NOT NULL,
	agent_id TEXT NOT NULL,
	agent_name TEXT NOT NULL,
	kind TEXT NOT NULL,
	title TEXT,
	body TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending',
	answer_json TEXT,
	created_at INTEGER NOT NULL,
	answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS hitl_agent_status ON hitl_requests(agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS hitl_message ON hitl_requests(message_id);
CREATE TABLE IF NOT EXISTS command_rules (
	id TEXT PRIMARY KEY,
	pattern TEXT NOT NULL,
	match_type TEXT NOT NULL DEFAULT 'prefix',
	action TEXT NOT NULL,
	reason TEXT,
	enabled INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS command_rules_enabled ON command_rules(enabled, created_at);
`);
		},
	},
	// 36: remove any pre-existing orphaned child rows left before foreign_keys = ON.
	{
		ensure: (db) => {
			db.exec(`
DELETE FROM room_members WHERE room_slug NOT IN (SELECT slug FROM rooms);
DELETE FROM room_messages WHERE room_slug NOT IN (SELECT slug FROM rooms);
DELETE FROM lane_tasks WHERE lane_slug NOT IN (SELECT slug FROM lanes);
DELETE FROM schedule_runs WHERE schedule_id NOT IN (SELECT id FROM schedules);
`);
		},
	},
];

/** The schema version this pulsar writes. */
export const SCHEMA_VERSION = 1 + MIGRATIONS.length;

type Row = Record<string, string | number | null>;

function toMessage(r: Row): Message {
	return {
		id: String(r.id),
		threadId: String(r.thread_id),
		fromId: String(r.from_id),
		fromName: String(r.from_name),
		to: String(r.to_spec),
		body: String(r.body),
		...(typeof r.image_refs === "string" && {
			imageRefs: JSON.parse(r.image_refs) as string[],
		}),
		...(typeof r.payload_json === "string" &&
			r.payload_json && {
				payload: JSON.parse(r.payload_json) as HitlPayload,
			}),
		priority: r.priority as Message["priority"],
		replyTo: (r.reply_to as string | null) ?? null,
		expectReply: Number(r.expect_reply) === 1,
		createdAt: Number(r.created_at),
		...(Number(r.tracked) > 0 ? { tracked: Number(r.tracked) as 1 | 2 } : {}),
	};
}

function toReceipt(r: Row): Receipt {
	return {
		messageId: String(r.message_id),
		agentId: String(r.agent_id),
		agentName: String(r.agent_name),
		state: r.state as ReceiptState,
		...(r.ordered_done === 1 && { orderedDone: true }),
		via: (r.via as string | null) ?? null,
		detail: (r.detail as string | null) ?? null,
		updatedAt: Number(r.updated_at),
		attempt: Number(r.attempt ?? 1) || 1,
		result: (r.result as string | null) ?? null,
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
		dueAt: r.due_at === null ? null : Number(r.due_at),
		deliveredGen: (r.delivered_gen as string | null) ?? null,
		ackedAt: r.acked_at === null ? null : Number(r.acked_at),
		resumeKey: (r.resume_key as string | null) ?? null,
	};
}

/** Final states as an SQL list. */
const FINAL_SQL = `(${Array.from(FINAL_STATES, (state) => `'${state}'`).join(", ")})`;
// A missing scope keeps the process-level behavior for other harnesses.
const IN_CONVERSATION = "(? = 0 OR r.resume_key IS NULL OR r.resume_key = ?)";
function scopeArgs(scope: string | null | undefined): [number, string | null] {
	return [Number(scope !== undefined), scope ?? null];
}

const PENDING_SELECT = `SELECT r.*, m.tracked, m.created_at FROM receipts r
	JOIN messages m ON m.id = r.message_id
	WHERE m.tracked > 0 AND r.sharing_revoked = 0 AND r.state NOT IN ${FINAL_SQL}`;

/** Saved self-description that survives a restart of the same session. */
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

	private stmt(sql: string): StatementSync {
		let s = this.stmts.get(sql);
		if (!s) {
			s = this.db.prepare(sql);
			this.stmts.set(sql, s);
		}
		return s;
	}

	/**
	 * Goes up on every write to messages or receipts (a send, a delivery, an
	 * inbox read, a reply, a prune): views of receipts recompute only when
	 * it moved.
	 */
	get messageWrites(): number {
		return this.writes;
	}

	/** Monotonic version for cached view state (receipts, archives, lineage, summaries). */
	get viewVersion(): number {
		return this.writes + this.viewVersionCounter;
	}

	/** The database file (`:memory:` for none). */
	readonly path: string;

	constructor(path: string) {
		this.path = path;
		this.db = new DatabaseSync(path);
		this.db.exec(PRAGMAS);
		this.migrate();
		// Two daemons may open the database at once; the first id written wins.
		this.db
			.prepare(
				"INSERT OR IGNORE INTO meta (key, value) VALUES ('machine_id', ?)",
			)
			.run(randomUUID());
	}

	/**
	 * Makes the database and its WAL and shared-memory files readable by this
	 * user only (0600): they hold message and transcript text. SQLite creates
	 * later WAL and -shm files with the database file's mode.
	 */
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

	/** The schema version on disk. */
	version(): number {
		const row = this.db.prepare("PRAGMA user_version").get() as Row;
		return Number(row.user_version);
	}

	/**
	 * Brings the schema to SCHEMA_VERSION, one transaction per step. Each step
	 * re-reads the version under the write lock, so a second process opening
	 * the same file skips what the first already did. A newer database is left
	 * alone.
	 */
	private migrate() {
		this.migrateSteps();
		// Ensure steps hold on every open (see `EnsureStep`).
		const ensures = MIGRATIONS.filter(
			(m): m is EnsureStep => typeof m !== "string",
		);
		if (ensures.length === 0 || this.version() < SCHEMA_VERSION) return;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			for (const m of ensures) m.ensure(this.db);
			this.db.exec("COMMIT");
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
	}

	private migrateSteps() {
		for (;;) {
			const before = this.version();
			if (before >= SCHEMA_VERSION) return;
			this.db.exec("BEGIN IMMEDIATE");
			try {
				const current = this.version();
				if (current === 0) {
					// Fresh, or a 1.x database (same tables, no version yet).
					this.db.exec(SCHEMA_V1);
					this.db.exec("PRAGMA user_version = 1");
				} else if (current < SCHEMA_VERSION) {
					const step = MIGRATIONS[current - 1]!;
					if (typeof step === "string") this.db.exec(step);
					else step.ensure(this.db);
					this.db.exec(`PRAGMA user_version = ${current + 1}`);
				}
				this.db.exec("COMMIT");
			} catch (e) {
				this.db.exec("ROLLBACK");
				throw e;
			}
		}
	}

	/** A `meta` value (pool owner, …); null when unset. */
	metaGet(key: string): string | null {
		const row = this.db
			.prepare("SELECT value FROM meta WHERE key = ?")
			.get(key) as Row | undefined;
		return row ? String(row.value) : null;
	}

	/** Pool membership entries (allow/deny by Tailscale node id). */
	poolMembers(): PoolMemberRow[] {
		return (
			this.db.prepare("SELECT * FROM pool_members ORDER BY name").all() as Row[]
		).map((r) => ({
			nodeId: String(r.node_id),
			name: String(r.name),
			login: (r.login as string | null) ?? null,
			verdict: r.verdict === "deny" ? "deny" : "allow",
			at: Number(r.at),
		}));
	}

	setPoolMember(m: PoolMemberRow) {
		this.db
			.prepare(
				`INSERT INTO pool_members (node_id, name, login, verdict, at) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(node_id) DO UPDATE SET name = excluded.name, login = excluded.login,
				   verdict = excluded.verdict, at = excluded.at`,
			)
			.run(m.nodeId, m.name, m.login, m.verdict, m.at);
	}

	removePoolMember(nodeId: string) {
		this.db.prepare("DELETE FROM pool_members WHERE node_id = ?").run(nodeId);
	}

	/** Recipient ids of a message that start with `prefix` (a range on the key, no full scan). */
	receiptIdsWithPrefix(messageId: string, prefix: string): Set<string> {
		const rows = this.db
			.prepare(
				"SELECT agent_id FROM receipts WHERE message_id = ? AND agent_id >= ? AND agent_id < ?",
			)
			.all(messageId, prefix, `${prefix}\uffff`) as Row[];
		return new Set(rows.map((r) => String(r.agent_id)));
	}

	/** Forgets a peer's machine-id binding (`pulsar mesh forget`). */
	removePeer(machineId: string) {
		this.db.prepare("DELETE FROM peers WHERE machine_id = ?").run(machineId);
	}

	/** This machine's stable random id, created on first run. */
	machineId(): string {
		if (!this.machine) {
			const row = this.db
				.prepare("SELECT value FROM meta WHERE key = 'machine_id'")
				.get() as Row;
			this.machine = String(row.value);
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
	 * `originMachine` is the machine id of a message that came from a peer.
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
		const r = this.stmt(
			`INSERT OR IGNORE INTO messages (id, thread_id, from_id, from_name, to_spec, body, priority, reply_to, expect_reply, created_at, origin_machine, received_at, tracked, image_refs, reply_refs, origin_operator, payload_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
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
		return Number(r.changes) > 0;
	}

	/** Return references stay in daemon storage and never enter a public Message. */
	addAddressedMessage(message: Message, recipients: string[]) {
		return this.addMessage(message, {
			replyRefs: Object.fromEntries(recipients.map((id) => [id, randomUUID()])),
		});
	}

	/** Called inside the same transaction as the visibility change. */
	revokeSessionDeliveries(agentId: string) {
		this.writes++;
		// A local delivery can be waiting for a child or an attachment before its first receipt.
		this.db
			.prepare(`INSERT OR IGNORE INTO receipts(message_id,agent_id,agent_name,state,updated_at,sharing_revoked)
			SELECT m.id, path.key, path.key, 'withdrawn', ?, 1 FROM messages m, json_each(m.reply_refs) path
			WHERE (m.from_id=? OR path.key=?) AND NOT EXISTS (SELECT 1 FROM receipts WHERE message_id=m.id AND agent_id=path.key)`)
			.run(Date.now(), agentId, agentId);
		this.db
			.prepare(`UPDATE receipts SET sharing_revoked=1,
			state=CASE WHEN state IN ('queued','held') THEN 'withdrawn' ELSE state END,
			due_at=NULL WHERE agent_id=? OR message_id IN (SELECT id FROM messages WHERE from_id=?)`)
			.run(agentId, agentId);
	}

	deliveryRevoked(messageId: string, agentId: string): boolean {
		return (
			this.stmt(
				"SELECT sharing_revoked FROM receipts WHERE message_id=? AND agent_id=?",
			).get(messageId, agentId)?.sharing_revoked === 1
		);
	}

	requireReplyProof(
		messageId: string,
		agentId: string,
		revision?: number,
		operator?: string | null,
	) {
		this.db
			.prepare(
				"UPDATE receipts SET proof_required=1, reply_revision=?, reply_operator=? WHERE message_id=? AND agent_id=? AND proof_required=0",
			)
			.run(revision ?? null, operator ?? null, messageId, agentId);
	}

	replyGrant(messageId: string, agentId: string) {
		const row = this.db
			.prepare(
				"SELECT proof_required, reply_revision, reply_operator FROM receipts WHERE message_id=? AND agent_id=?",
			)
			.get(messageId, agentId);
		return {
			required: row?.proof_required === 1,
			operator:
				typeof row?.reply_operator === "string" ? row.reply_operator : null,
			revision:
				typeof row?.reply_revision === "number" ? row.reply_revision : null,
		};
	}

	originOperator(messageId: string): string | null {
		const value = this.db
			.prepare("SELECT origin_operator FROM messages WHERE id=?")
			.get(messageId)?.origin_operator;
		return typeof value === "string" ? value : null;
	}

	replyRefs(messageId: string): Record<string, string> | null {
		const row = this.db
			.prepare("SELECT reply_refs FROM messages WHERE id=?")
			.get(messageId);
		return typeof row?.reply_refs === "string"
			? JSON.parse(row.reply_refs)
			: null;
	}

	saveUploadedImage(
		id: string,
		login: string,
		agent: string,
		image: UploadedImage,
	) {
		this.db
			.prepare(
				"INSERT INTO uploaded_images(id,login,agent,path,mime_type,size,sha256,expires) VALUES(?,?,?,?,?,?,?,?)",
			)
			.run(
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
		const query = this.db.prepare(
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

	/** Reserve the same per-session budget as a managed transcript; duplicate bytes count once. */
	reserveOutgoingMedia(agent: string, digest: string, bytes: number): boolean {
		this.db
			.prepare(`INSERT OR IGNORE INTO outgoing_media(agent,digest,bytes)
			SELECT ?,?,? WHERE (SELECT count(*)<256 AND coalesce(sum(bytes),0)+? <= 33554432 FROM outgoing_media WHERE agent=?)`)
			.run(agent, digest, bytes, bytes, agent);
		return Boolean(
			this.db
				.prepare(
					"SELECT 1 FROM outgoing_media WHERE agent=? AND digest=? AND bytes=?",
				)
				.get(agent, digest, bytes),
		);
	}

	saveOutgoingPreview(agent: string, messageId: string, ref: OutgoingPreview) {
		this.db
			.prepare(
				"INSERT OR IGNORE INTO outgoing_previews(agent,message_id,upload,ref) VALUES(?,?,?,?)",
			)
			.run(agent, messageId, ref.upload, JSON.stringify(ref));
	}

	outgoingPreviews(agent: string, messageId: string): OutgoingPreview[] {
		return this.db
			.prepare(
				"SELECT ref FROM outgoing_previews WHERE agent=? AND message_id=? AND published=1 ORDER BY rowid",
			)
			.all(agent, messageId)
			.map((row) => JSON.parse(String(row.ref)) as OutgoingPreview);
	}

	getMessage(id: string): Message | null {
		const row = this.stmt("SELECT * FROM messages WHERE id = ?").get(id) as
			| Row
			| undefined;
		return row ? toMessage(row) : null;
	}

	/**
	 * Writes a receipt, guarded: within one
	 * attempt a final state stays settled. A confirmation can resolve an unknown
	 * handoff, and a recipient can finish after replying. A higher attempt can reopen other states.
	 * An agent acknowledgement never falls back to sent, delivered, or read.
	 * Omitting `attempt` keeps the stored one. Returns false if the guard rejected the write.
	 */
	setReceipt(
		r: Receipt,
		resumeKey?: string | null,
		queuedAction: QueuedDeliveryAction = "wait",
	): boolean {
		this.writes++;
		const attempt = r.attempt ?? null;
		const result = this.stmt(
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
		).run(
			r.messageId,
			r.agentId,
			r.agentName,
			r.state,
			r.via,
			r.detail,
			r.updatedAt,
			attempt,
			r.result ?? null,
			resumeKey ?? null,
			queuedAction,
			Number(r.orderedDone === true),
		);
		return Number(result.changes) > 0;
	}

	/** Save the exact Codex input before invoking its queue API. */
	reserveProviderDelivery(
		messageId: string,
		agentId: string,
		identity: ProviderDelivery | null,
	) {
		if (!identity) {
			this.db
				.prepare(`UPDATE receipts SET state='queued', via=NULL, provider_thread=NULL, provider_input=NULL, provider_check_at=NULL
				WHERE message_id=? AND agent_id=? AND via='codex-queue-pending'`)
				.run(messageId, agentId);
			return true;
		}
		return (
			this.db
				.prepare(`UPDATE receipts SET state='sent', via='codex-queue-pending',
			 due_at=NULL, provider_thread=?, provider_input=?, provider_check_at=?
			WHERE message_id=? AND agent_id=? AND state IN ('queued','sent') AND provider_input IS NULL`)
				.run(
					identity.threadId,
					identity.inputId,
					Date.now() + 15_000,
					messageId,
					agentId,
				).changes > 0
		);
	}

	dueProviderDeliveries(now: number) {
		const rows = this.db
			.prepare(`SELECT r.*, COALESCE(m.received_at, m.created_at) AS created_at FROM receipts r JOIN messages m ON m.id=r.message_id
			WHERE provider_check_at <= ? AND state IN ('sent','unknown')
			ORDER BY provider_check_at LIMIT 4`)
			.all(now);
		return rows.map((row) => ({
			receipt: toReceipt(row as Row),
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
		this.db
			.prepare(`UPDATE receipts SET provider_check_at=? WHERE message_id=? AND agent_id=?
			AND provider_thread=? AND provider_input=? AND state IN ('sent','unknown')`)
			.run(at, r.messageId, r.agentId, identity.threadId, identity.inputId);
	}

	confirmProviderDelivery(r: Receipt, identity: ProviderDelivery, now: number) {
		return (
			this.db
				.prepare(`UPDATE receipts SET state='delivered', via='codex-queue-consumed',
			detail=NULL, updated_at=?, provider_check_at=NULL, due_at=NULL
			WHERE message_id=? AND agent_id=? AND provider_thread=? AND provider_input=?
			AND state IN ('sent','unknown')`)
				.run(now, r.messageId, r.agentId, identity.threadId, identity.inputId)
				.changes > 0
		);
	}

	/** A hook whose daemon exited cannot confirm its last local handoff.
	 * The host may already have consumed the text, so retry is explicit. */
	recoverNativeHookReceipts() {
		this.db
			.prepare(
				`UPDATE receipts SET state = 'unknown', due_at = NULL, detail = ?, updated_at = ?
			 WHERE state = 'sent' AND via IN ('native-hook','native-wake','codex-queue-pending')
			 AND (instr(agent_id, '/') = 0 OR (instr(agent_id, ':') BETWEEN 1 AND instr(agent_id, '/') - 1
				 AND substr(agent_id, instr(agent_id, '/'), 5) = '/sub:'))`,
			)
			.run(
				"Delivery unknown: the daemon restarted before the native session confirmed submission.",
				Date.now(),
			);
	}

	/** Writes a receipt without the guard (`done` after the agent's own reply). */
	forceReceipt(r: Receipt) {
		this.writes++;
		this.db
			.prepare(
				`UPDATE receipts SET state = ?, via = COALESCE(?, via), detail = ?, updated_at = ?,
				   attempt = COALESCE(?, attempt), result = COALESCE(?, result)
				 WHERE message_id = ? AND agent_id = ?`,
			)
			.run(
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

	/** Sets how a stored message is tracked (a `nack retry` on an untracked one). */
	setTracked(messageId: string, level: 0 | 1 | 2) {
		this.db
			.prepare("UPDATE messages SET tracked = ? WHERE id = ?")
			.run(level, messageId);
	}

	/** One agent's receipt for a message. */
	receipt(messageId: string, agentId: string): Receipt | null {
		const row = this.stmt(
			"SELECT * FROM receipts WHERE message_id = ? AND agent_id = ?",
		).get(messageId, agentId) as Row | undefined;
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
		const result = this.db
			.prepare(
				`UPDATE receipts SET via = ?, delivered_gen = ?, due_at = ?, detail = ?, updated_at = ?
			 WHERE message_id = ? AND agent_id = ? AND state = 'sent'
			   AND EXISTS (SELECT 1 FROM messages WHERE id = receipts.message_id AND priority = 'urgent')
			   AND (via = 'extension' OR (via = ? AND delivered_gen = ?))`,
			)
			.run(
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
		if (result.changes) this.writes++;
		return !!result.changes;
	}

	acpSteerOwner(message: string, agent: string): string | null {
		const row = this.db
			.prepare(
				"SELECT delivered_gen FROM receipts WHERE message_id = ? AND agent_id = ? AND state = 'sent' AND via IN (?,?)",
			)
			.get(message, agent, PI_STEER_OWNED, ACP_STEER_OWNED) as Row | undefined;
		return (row?.delivered_gen as string | null | undefined) ?? null;
	}

	pendingAcpSteers(now: number): { receipt: Receipt; owner: string }[] {
		return (
			this.db
				.prepare(
					"SELECT * FROM receipts WHERE due_at <= ? AND state = 'sent' AND via IN (?,?) ORDER BY due_at LIMIT 200",
				)
				.all(now, PI_STEER_OWNED, ACP_STEER_OWNED) as Row[]
		).map((row) => ({
			receipt: toReceipt(row),
			owner: String(row.delivered_gen ?? ""),
		}));
	}

	receiptResumeKey(messageId: string, agentId: string): string | null {
		const row = this.stmt(
			"SELECT resume_key FROM receipts WHERE message_id = ? AND agent_id = ?",
		).get(messageId, agentId) as { resume_key: string | null } | undefined;
		return row?.resume_key ?? null;
	}

	waitingByResumeKey(key: string): Pick<Receipt, "messageId" | "agentId">[] {
		return this.db
			.prepare(
				`SELECT message_id AS messageId, agent_id AS agentId FROM receipts
				 WHERE resume_key = ? AND state IN ('queued', 'held')`,
			)
			.all(key) as Pick<Receipt, "messageId" | "agentId">[];
	}

	pendingDelivery(messageId: string, agentId: string): PendingDelivery | null {
		const row = this.db
			.prepare(`${PENDING_SELECT} AND r.message_id = ? AND r.agent_id = ?`)
			.get(messageId, agentId) as Row | undefined;
		return row ? toPending(row) : null;
	}

	/** Tracked receipts not yet final for one agent. */
	pendingFor(agentId: string): PendingDelivery[] {
		return (
			this.db
				.prepare(
					`${PENDING_SELECT} AND r.agent_id = ? ORDER BY m.created_at, m.rowid`,
				)
				.all(agentId) as Row[]
		).map(toPending);
	}

	/** Tracked receipts not yet final that reached a session with this resume key. */
	pendingByResumeKey(key: string): PendingDelivery[] {
		return (
			this.db
				.prepare(
					`${PENDING_SELECT} AND r.resume_key = ? ORDER BY m.created_at, m.rowid`,
				)
				.all(key) as Row[]
		).map(toPending);
	}

	/** Tracked receipts whose next scheduler action is due. */
	dueDeliveries(now: number, limit = 200): PendingDelivery[] {
		return (
			this.db
				.prepare(
					`${PENDING_SELECT} AND r.due_at IS NOT NULL AND r.due_at <= ? ORDER BY r.due_at, m.created_at, m.rowid LIMIT ?`,
				)
				.all(now, limit) as Row[]
		).map(toPending);
	}

	/** Clears the due time of receipts that became final (nothing left to schedule). */
	clearFinalDue() {
		this.db
			.prepare(
				`UPDATE receipts SET due_at = NULL WHERE due_at IS NOT NULL AND state IN ${FINAL_SQL}`,
			)
			.run();
	}

	/**
	 * Updates a receipt's delivery bookkeeping. `undefined` keeps a field;
	 * `null` clears it.
	 */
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
		const sets: string[] = [];
		const args: Array<string | number | null> = [];
		const put = (col: string, v: string | number | null | undefined) => {
			if (v === undefined) return;
			sets.push(`${col} = ?`);
			args.push(v);
		};
		put("due_at", f.dueAt);
		put("queued_action", f.queuedAction);
		put("delivered_gen", f.deliveredGen);
		put("acked_at", f.ackedAt);
		put("resume_key", f.resumeKey);
		if (sets.length === 0) return;
		this.db
			.prepare(
				`UPDATE receipts SET ${sets.join(", ")} WHERE message_id = ? AND agent_id = ?`,
			)
			.run(...args, messageId, agentId);
	}

	/** Moves one receipt to another agent (a pi/omp session resumed under a new pid). */
	moveReceipt(
		messageId: string,
		fromAgentId: string,
		toAgentId: string,
		toName: string,
	) {
		this.writes++;
		this.db
			.prepare(
				"UPDATE OR IGNORE receipts SET agent_id = ?, agent_name = ? WHERE message_id = ? AND agent_id = ?",
			)
			.run(toAgentId, toName, messageId, fromAgentId);
	}

	receiptsFor(messageId: string): Receipt[] {
		return (
			this.db
				.prepare("SELECT * FROM receipts WHERE message_id = ?")
				.all(messageId) as Row[]
		).map(toReceipt);
	}

	/** One page of a message's receipts, optionally in one state, in a stable order. */
	receiptPage(
		messageId: string,
		state: ReceiptState | null,
		offset: number,
		limit: number,
	): Receipt[] {
		const rows = state
			? this.db
					.prepare(
						`SELECT * FROM receipts WHERE message_id = ? AND state = ?
						 ORDER BY agent_name, agent_id LIMIT ? OFFSET ?`,
					)
					.all(messageId, state, limit, offset)
			: this.db
					.prepare(
						`SELECT * FROM receipts WHERE message_id = ?
						 ORDER BY agent_name, agent_id LIMIT ? OFFSET ?`,
					)
					.all(messageId, limit, offset);
		return (rows as Row[]).map(toReceipt);
	}

	/** Agents with at least `cap` unread messages (one query for a whole page or send). */
	fullInboxes(cap: number): Set<string> {
		if (
			this.fullInboxesCache &&
			this.fullInboxesCache.writes === this.writes &&
			this.fullInboxesCache.cap === cap
		)
			return this.fullInboxesCache.result;
		const rows = this.stmt(
			`SELECT agent_id FROM receipts WHERE state = 'queued'
			 GROUP BY agent_id HAVING COUNT(*) >= ?`,
		).all(cap) as Row[];
		const result = new Set(rows.map((r) => String(r.agent_id)));
		this.fullInboxesCache = { writes: this.writes, cap, result };
		return result;
	}

	/** Small daemon state in the `meta` table, by key prefix (`session:`). */
	metaByPrefix(prefix: string): Array<{ key: string; value: string }> {
		return (
			this.db
				.prepare("SELECT key, value FROM meta WHERE key >= ? AND key < ?")
				.all(prefix, `${prefix}\uffff`) as Row[]
		).map((r) => ({ key: String(r.key), value: String(r.value) }));
	}

	metaSet(key: string, value: string) {
		this.db
			.prepare(
				"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
	}

	/** Persists an at-most-once claim before sending an external action. */
	metaSetOnce(key: string, value: string): boolean {
		return (
			this.db
				.prepare(
					"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
				)
				.run(key, value).changes > 0
		);
	}

	metaDelete(key: string) {
		this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
	}

	/** Records an action taken on someone's behalf (who, what, on whom, outcome). */
	audit(row: {
		principal: string;
		op: string;
		target: string | null;
		detail: string | null;
		ok: boolean;
		at?: number;
	}) {
		this.db
			.prepare(
				"INSERT INTO audit (at, principal, op, target, detail, ok) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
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
		return (
			this.db
				.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?")
				.all(limit) as Row[]
		).map((r) => ({
			at: Number(r.at),
			principal: String(r.principal),
			op: String(r.op),
			target: r.target === null ? null : String(r.target),
			detail: r.detail === null ? null : String(r.detail),
			ok: Number(r.ok) === 1,
		}));
	}

	/** How many of a message's receipts are in each state. */
	receiptTotals(messageId: string): Partial<Record<ReceiptState, number>> {
		const rows = this.db
			.prepare(
				"SELECT state, COUNT(*) AS n FROM receipts WHERE message_id = ? GROUP BY state",
			)
			.all(messageId) as Row[];
		const totals: Partial<Record<ReceiptState, number>> = {};
		for (const r of rows) totals[r.state as ReceiptState] = Number(r.n);
		return totals;
	}

	/**
	 * Messages the human operator sent to an agent from the app (`user:<login>`,
	 * or a peer's copy `<machine>/user:<login>`), newest first, whatever their
	 * receipt state: a pushed (delivered, read, replied) one counts too.
	 */
	fromHumansTo(agentId: string, limit = 5): Message[] {
		return (
			this.stmt(
				`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id
				 WHERE r.agent_id = ? AND (m.from_id LIKE 'user:%' OR m.from_id LIKE '%/user:%')
				 ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
			).all(agentId, limit) as Row[]
		).map(toMessage);
	}

	/** The addressed input appeared in the harness transcript for this delivery attempt. */
	confirmTranscriptDelivery(
		agentId: string,
		messageId: string,
		attempt: number,
	) {
		const result = this.db
			.prepare(
				`UPDATE receipts SET state = 'delivered', updated_at = ?
			 WHERE agent_id = ? AND message_id = ? AND attempt = ? AND state = 'sent'
			 AND (via IS NULL OR via NOT IN (?, ?))`,
			)
			.run(
				Date.now(),
				agentId,
				messageId,
				attempt,
				PI_STEER_OWNED,
				ACP_STEER_OWNED,
			);
		if (result.changes) this.writes++;
	}

	/**
	 * Messages waiting for an agent, oldest first. A message pushed into the
	 * agent's conversation is `delivered`, not waiting, so it is not repeated.
	 */
	unread(
		agentId: string,
		limit = 50,
		after?: Pick<Message, "createdAt" | "id">,
		scope?: string | null,
	): Message[] {
		return (
			this.stmt(
				`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id
				 WHERE r.agent_id = ? AND r.state = 'queued' AND ${IN_CONVERSATION}
				 AND (? IS NULL OR (m.created_at, m.rowid) >
				   (SELECT created_at, rowid FROM messages WHERE id = ? AND created_at = ?))
				 ORDER BY m.created_at, m.rowid LIMIT ?`,
			).all(
				agentId,
				...scopeArgs(scope),
				after?.id ?? null,
				after?.id ?? null,
				after?.createdAt ?? null,
				limit,
			) as Row[]
		).map(toMessage);
	}

	unreadCount(agentId: string, scope?: string | null): number {
		const row = this.stmt(
			`SELECT COUNT(*) AS n FROM receipts r WHERE agent_id = ? AND state = 'queued' AND ${IN_CONVERSATION}`,
		).get(agentId, ...scopeArgs(scope)) as Row;
		return Number(row.n);
	}

	markRead(agentId: string, messageIds: string[], now: number) {
		this.writes++;
		const stmt = this.stmt(
			`UPDATE receipts SET state = 'read', updated_at = ?
			 WHERE agent_id = ? AND message_id = ? AND state IN ('queued', 'delivered', 'held')`,
		);
		for (const id of messageIds) stmt.run(now, agentId, id);
	}

	/** A reply moves the original's receipt for the replier to `replied`. */
	markReplied(agentId: string, messageId: string, now: number) {
		this.writes++;
		this.stmt(
			`UPDATE receipts SET state = 'replied', updated_at = ? WHERE agent_id = ? AND message_id = ? AND state <> 'done'`,
		).run(now, agentId, messageId);
	}

	/** Held messages for an agent (inbound policy `hold`), oldest first. */
	held(agentId: string, scope?: string | null): Message[] {
		return (
			this.db
				.prepare(
					`SELECT m.* FROM messages m JOIN receipts r ON r.message_id = m.id
					 WHERE r.agent_id = ? AND r.state = 'held' AND ${IN_CONVERSATION}
					 ORDER BY m.created_at, m.rowid`,
				)
				.all(agentId, ...scopeArgs(scope)) as Row[]
		).map(toMessage);
	}

	/**
	 * An agent's receipts that may not be in its conversation yet (waiting,
	 * held, handed to the harness), oldest first, with each message and the
	 * next scheduler time (the queue strip, src/service/queue.ts).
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
		const rows = this.db
			.prepare(
				`SELECT m.*, r.message_id AS r_message_id, r.agent_id AS r_agent_id,
				   r.agent_name AS r_agent_name, r.state AS r_state, r.via AS r_via,
				   r.detail AS r_detail, r.updated_at AS r_updated_at,
				   r.attempt AS r_attempt, r.due_at AS r_due_at, r.queued_action
				 FROM messages m JOIN receipts r ON r.message_id = m.id
				 WHERE r.agent_id = ? AND r.state IN ('queued', 'held', 'sent')
				 AND ${IN_CONVERSATION}
				 ORDER BY m.created_at, m.rowid LIMIT ?`,
			)
			.all(agentId, ...scopeArgs(scope), limit) as Row[];
		return rows.map((r) => ({
			message: toMessage(r),
			receipt: {
				messageId: String(r.r_message_id),
				agentId: String(r.r_agent_id),
				agentName: String(r.r_agent_name),
				state: r.r_state as ReceiptState,
				via: (r.r_via as string | null) ?? null,
				detail: (r.r_detail as string | null) ?? null,
				updatedAt: Number(r.r_updated_at),
				attempt: Number(r.r_attempt ?? 1),
			},
			dueAt: r.r_due_at == null ? null : Number(r.r_due_at),
			queuedAction: r.queued_action as QueuedDeliveryAction,
		}));
	}

	/**
	 * Withdraws one receipt while it is still waiting or held (never one the
	 * harness has). Returns false when it already moved on.
	 */
	withdrawReceipt(
		messageId: string,
		agentId: string,
		detail: string,
		now: number,
	): boolean {
		this.writes++;
		const r = this.db
			.prepare(
				`UPDATE receipts SET state = 'withdrawn', via = 'operator', detail = ?,
				   updated_at = ?, due_at = NULL
				 WHERE message_id = ? AND agent_id = ? AND state IN ('queued', 'held')`,
			)
			.run(detail, now, messageId, agentId);
		return Number(r.changes) > 0;
	}

	/** Replaces a stored message's body (an edit before delivery). */
	setMessageBody(messageId: string, body: string) {
		this.writes++;
		const old = this.getMessage(messageId);
		const refs =
			old?.imageRefs && retainedImageRefs(old.imageRefs, old.body, body);
		this.db
			.prepare("UPDATE messages SET body = ?, image_refs = ? WHERE id = ?")
			.run(body, refs?.length ? JSON.stringify(refs) : null, messageId);
		if (old?.body.includes("Attached: ")) {
			const kept = new Set(splitAttached(body).files.map((f) => f.path));
			for (const file of splitAttached(old.body).files) {
				const id = attachedUploadId(file.path);
				if (id && !kept.has(file.path))
					this.db
						.prepare(
							"DELETE FROM outgoing_previews WHERE message_id=? AND upload=? AND published=0",
						)
						.run(messageId, id);
			}
		}
	}

	/**
	 * Moves an agent's receipts to a new id (a session re-registered). Where the
	 * new id already has a receipt for the same message, that one is kept and the
	 * old id's copy is dropped.
	 */
	reassign(fromAgentId: string, toAgentId: string) {
		this.writes++;
		if (fromAgentId === toAgentId) return;
		this.db
			.prepare("UPDATE OR IGNORE receipts SET agent_id = ? WHERE agent_id = ?")
			.run(toAgentId, fromAgentId);
		this.db.prepare("DELETE FROM receipts WHERE agent_id = ?").run(fromAgentId);
	}

	repliesTo(messageId: string): Message[] {
		return (
			this.db
				.prepare(
					"SELECT * FROM messages WHERE reply_to = ? ORDER BY created_at ASC",
				)
				.all(messageId) as Row[]
		).map(toMessage);
	}

	thread(
		threadId: string,
		limit = 200,
		agentId: string | null = null,
	): Message[] {
		if (agentId) {
			const rows = this.db
				.prepare(`SELECT m.* FROM messages m WHERE thread_id = ?
				AND (m.from_id = ? OR EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.agent_id = ?))
				ORDER BY m.created_at ASC LIMIT ?`)
				.all(threadId, agentId, agentId, limit) as Row[];
			return rows.map(toMessage);
		}
		return (
			this.db
				.prepare(
					"SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?",
				)
				.all(threadId, limit) as Row[]
		).map(toMessage);
	}

	/** Search messages an agent sent or received. Empty query = most recent. */
	search(agentId: string | null, query: string, limit = 50): Message[] {
		const like = `%${query.replace(/[%_]/g, "\\$&")}%`;
		const rows = agentId
			? this.db
					.prepare(
						`SELECT DISTINCT m.* FROM messages m LEFT JOIN receipts r ON r.message_id = m.id
						 WHERE (m.from_id = ? OR r.agent_id = ?) AND m.body LIKE ? ESCAPE '\\'
						 ORDER BY m.created_at DESC LIMIT ?`,
					)
					.all(agentId, agentId, like, limit)
			: this.db
					.prepare(
						`SELECT * FROM messages WHERE body LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?`,
					)
					.all(like, limit);
		return (rows as Row[]).map(toMessage);
	}

	assignedName(
		agentId: string,
	): { name: string; base: string | null } | undefined {
		return this.db
			.prepare("SELECT name,base FROM agent_names WHERE agent_id=?")
			.get(agentId) as { name: string; base: string | null } | undefined;
	}
	nameOwner(name: string): string | null {
		return (
			(this.db
				.prepare("SELECT agent_id FROM agent_names WHERE name=?")
				.get(name)?.agent_id as string) ?? null
		);
	}
	assignName(agentId: string, base: string, name: string) {
		this.db
			.prepare(
				"INSERT INTO agent_names(agent_id,base,name) VALUES (?,?,?) ON CONFLICT(agent_id) DO UPDATE SET base=excluded.base,name=excluded.name",
			)
			.run(agentId, base, name);
	}
	releaseName(agentId: string) {
		this.db.prepare("DELETE FROM agent_names WHERE agent_id=?").run(agentId);
	}
	releaseAbsentNames(liveIds: string[]) {
		this.db
			.prepare(
				"DELETE FROM agent_names WHERE agent_id NOT IN (SELECT value FROM json_each(?))",
			)
			.run(JSON.stringify(liveIds));
	}

	saveIdentity(agentId: string, id: SavedIdentity, now: number) {
		this.db
			.prepare(
				`INSERT INTO identities (agent_id, name, tags, summary, inbound, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(agent_id) DO UPDATE SET name = excluded.name, tags = excluded.tags,
				   summary = excluded.summary, inbound = excluded.inbound, updated_at = excluded.updated_at`,
			)
			.run(
				agentId,
				id.name,
				JSON.stringify(id.tags),
				id.activity,
				id.inbound,
				now,
			);
	}

	loadIdentity(agentId: string): SavedIdentity | null {
		const row = this.db
			.prepare("SELECT * FROM identities WHERE agent_id = ?")
			.get(agentId) as Row | undefined;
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
			name: (row.name as string | null) ?? null,
			tags,
			activity: (row.summary as string | null) ?? null,
			inbound: (row.inbound as Agent["inbound"] | null) ?? null,
		};
	}

	/** Drops messages older than `maxAgeMs`. */
	prune(now: number, maxAgeMs: number) {
		this.writes++;
		const cutoff = now - maxAgeMs;
		this.db
			.prepare(
				"DELETE FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE created_at < ?)",
			)
			.run(cutoff);
		this.db
			.prepare(
				"DELETE FROM outgoing_previews WHERE published=0 AND message_id IN (SELECT id FROM messages WHERE created_at < ?)",
			)
			.run(cutoff);
		this.db.prepare("DELETE FROM messages WHERE created_at < ?").run(cutoff);
		this.db.prepare("DELETE FROM uploaded_images WHERE expires <= ?").run(now);
	}

	// --- Federation (the pool): message origin, outbox, peers ---

	/** The machine id a stored message came from; null for one sent on this node. */
	originOf(messageId: string): string | null {
		const row = this.db
			.prepare("SELECT origin_machine FROM messages WHERE id = ?")
			.get(messageId) as Row | undefined;
		return (row?.origin_machine as string | null | undefined) ?? null;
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
		const existing = this.db
			.prepare(
				"SELECT target_ids FROM outbox WHERE peer_machine = ? AND message_id = ?",
			)
			.get(peer, messageId) as Row | undefined;
		const ids = existing
			? [
					...new Set([
						...(JSON.parse(String(existing.target_ids)) as string[]),
						...targetIds,
					]),
				]
			: targetIds;
		this.db
			.prepare(
				`INSERT INTO outbox (peer_machine, message_id, target_ids, attempts, next_attempt_at, created_at, expires_at, sender)
				 VALUES (?, ?, ?, 0, ?, ?, ?, ?)
				 ON CONFLICT(peer_machine, message_id) DO UPDATE SET
				   target_ids = excluded.target_ids, next_attempt_at = excluded.next_attempt_at,
				   sender = COALESCE(excluded.sender, outbox.sender)`,
			)
			.run(peer, messageId, JSON.stringify(ids), now, now, expiresAt, sender);
	}

	/** One peer's outbox entries due by `now`, oldest first. */
	outboxDue(peer: string, now: number, limit = 200): OutboxEntry[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM outbox WHERE peer_machine = ? AND next_attempt_at <= ?
				 ORDER BY created_at LIMIT ?`,
			)
			.all(peer, now, limit) as Row[];
		return rows.map(toOutbox);
	}

	/** The peers with at least one entry due by `now`. */
	outboxDuePeers(now: number): string[] {
		const rows = this.db
			.prepare(
				"SELECT DISTINCT peer_machine FROM outbox WHERE next_attempt_at <= ?",
			)
			.all(now) as Row[];
		return rows.map((r) => String(r.peer_machine));
	}

	/** Every queued entry for a peer (for receipts and counts). */
	outboxFor(peer: string): OutboxEntry[] {
		return (
			this.db
				.prepare(
					"SELECT * FROM outbox WHERE peer_machine = ? ORDER BY created_at",
				)
				.all(peer) as Row[]
		).map(toOutbox);
	}

	/** A done receipt must not close the reply path before the reply has reached its peer. */
	hasOutgoingReply(peer: string, messageId: string, fromId: string): boolean {
		return Boolean(
			this.db
				.prepare(
					`SELECT 1 FROM messages m JOIN outbox o ON o.message_id = m.id
			 WHERE m.reply_to = ? AND m.from_id = ? AND o.peer_machine = ? LIMIT 1`,
				)
				.get(messageId, fromId, peer),
		);
	}

	/** Outbox entries on the wire to their peer right now (memory only). */
	private outboxSending = new Set<string>();

	/** Marks a peer's outbox entries as being sent (or no longer). */
	outboxMarkSending(peer: string, messageIds: string[], on: boolean) {
		for (const id of messageIds) {
			const key = `${peer}\0${id}`;
			if (on) this.outboxSending.add(key);
			else this.outboxSending.delete(key);
		}
	}

	/** True while a peer's outbox entry is on the wire: too late to change it. */
	outboxIsSending(peer: string, messageId: string): boolean {
		return this.outboxSending.has(`${peer}\0${messageId}`);
	}

	outboxDone(peer: string, messageId: string) {
		this.db
			.prepare("DELETE FROM outbox WHERE peer_machine = ? AND message_id = ?")
			.run(peer, messageId);
	}

	outboxRetry(peer: string, messageId: string, next: number, error: string) {
		this.db
			.prepare(
				`UPDATE outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
				 WHERE peer_machine = ? AND message_id = ?`,
			)
			.run(next, error.slice(0, 500), peer, messageId);
	}

	/**
	 * Drops one target from a peer's outbox entry; the entry goes once no
	 * target is left. False when the target was not waiting there.
	 */
	outboxDropTarget(peer: string, messageId: string, targetId: string): boolean {
		// Already on the wire: the peer may deliver it, so it can't be dropped.
		if (this.outboxIsSending(peer, messageId)) return false;
		const row = this.db
			.prepare(
				"SELECT target_ids FROM outbox WHERE peer_machine = ? AND message_id = ?",
			)
			.get(peer, messageId) as Row | undefined;
		if (!row) return false;
		const ids = JSON.parse(String(row.target_ids)) as string[];
		if (!ids.includes(targetId)) return false;
		const left = ids.filter((id) => id !== targetId);
		this.writes++;
		if (left.length === 0) this.outboxDone(peer, messageId);
		else
			this.db
				.prepare(
					"UPDATE outbox SET target_ids = ? WHERE peer_machine = ? AND message_id = ?",
				)
				.run(JSON.stringify(left), peer, messageId);
		return true;
	}

	/** Makes every entry for a peer due now (its link came back). */
	outboxWake(peer: string, now: number) {
		this.db
			.prepare("UPDATE outbox SET next_attempt_at = ? WHERE peer_machine = ?")
			.run(now, peer);
	}

	/** Removes and returns entries past their expiry. */
	outboxExpire(now: number): OutboxEntry[] {
		const rows = (
			this.db
				.prepare("SELECT * FROM outbox WHERE expires_at <= ?")
				.all(now) as Row[]
		).map(toOutbox);
		if (rows.length)
			this.db.prepare("DELETE FROM outbox WHERE expires_at <= ?").run(now);
		return rows;
	}

	/** Starts (or replaces) tracking a copy a peer delivered, for its receipts. */
	trackSet(t: TrackedCopy) {
		this.db
			.prepare(
				`INSERT INTO fed_tracking (message_id, machine_id, targets, sig, until) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(message_id) DO UPDATE SET machine_id = excluded.machine_id,
				   targets = excluded.targets, sig = excluded.sig, until = excluded.until`,
			)
			.run(t.messageId, t.machineId, JSON.stringify(t.targets), t.sig, t.until);
	}

	trackSig(messageId: string, sig: string) {
		this.db
			.prepare("UPDATE fed_tracking SET sig = ? WHERE message_id = ?")
			.run(sig, messageId);
	}

	/** Live tracked copies; drops the expired ones. */
	tracked(now: number): TrackedCopy[] {
		this.db.prepare("DELETE FROM fed_tracking WHERE until < ?").run(now);
		return (this.db.prepare("SELECT * FROM fed_tracking").all() as Row[]).map(
			(r) => ({
				messageId: String(r.message_id),
				machineId: String(r.machine_id),
				targets: JSON.parse(String(r.targets)) as string[],
				sig: String(r.sig),
				until: Number(r.until),
			}),
		);
	}

	/** Remembers a pool peer (what its hello said). */
	savePeer(p: PeerRecord, now: number) {
		this.db
			.prepare(
				`INSERT INTO peers (machine_id, name, node, dns_name, allowed, pulsar_version, fed_protocol, last_seen, created_at, port)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(machine_id) DO UPDATE SET
				   name = excluded.name, node = excluded.node, dns_name = excluded.dns_name,
				   allowed = excluded.allowed, pulsar_version = excluded.pulsar_version,
				   fed_protocol = excluded.fed_protocol, last_seen = excluded.last_seen,
				   port = COALESCE(peers.port, excluded.port)`,
			)
			.run(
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
		return (
			this.db.prepare("SELECT * FROM peers ORDER BY name").all() as Row[]
		).map((r) => ({
			machineId: String(r.machine_id),
			name: String(r.name),
			node: (r.node as string | null) ?? null,
			dnsName: (r.dns_name as string | null) ?? null,
			port: r.port === null || r.port === undefined ? null : Number(r.port),
			allowed: Number(r.allowed) === 1,
			pulsarVersion: (r.pulsar_version as string | null) ?? null,
			fedProtocol: r.fed_protocol
				? (JSON.parse(String(r.fed_protocol)) as [number, number])
				: null,
			lastSeen: Number(r.last_seen),
		}));
	}

	private loadLineage(): Map<string, AgentLineage> {
		if (!this.lineageCache) {
			const rows = this.stmt(
				"SELECT agent_id, parent_id, kind FROM agent_lineage",
			).all() as Row[];
			const map = new Map<string, AgentLineage>();
			for (const r of rows) {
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
			const rows = this.stmt(
				"SELECT agent_id FROM agent_archives",
			).all() as Row[];
			this.archivesCache = new Set(rows.map((r) => String(r.agent_id)));
		}
		return this.archivesCache;
	}

	/** Records spawn/fork/handoff parent relationship for an agent. */
	setLineage(
		agentId: string,
		parentId: string,
		kind: "spawn" | "fork" | "handoff",
		now = Date.now(),
	) {
		this.stmt(
			`INSERT INTO agent_lineage (agent_id, parent_id, kind, created_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET
			   parent_id = excluded.parent_id,
			   kind = excluded.kind,
			   created_at = excluded.created_at`,
		).run(agentId, parentId, kind, now);
		this.lineageCache?.set(agentId, { parentId, kind });
		this.viewVersionCounter++;
	}

	getLineage(agentId: string): AgentLineage | null {
		return this.loadLineage().get(agentId) ?? null;
	}

	/** Direct children started/forked/handed-off by `parentId`. */
	lineageChildren(parentId: string): string[] {
		return (
			this.stmt(
				"SELECT agent_id FROM agent_lineage WHERE parent_id = ? ORDER BY created_at DESC",
			).all(parentId) as Row[]
		).map((r) => String(r.agent_id));
	}

	/** Returns true when `targetId` is a direct or transitive child of `ancestorId`. */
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

	allLineage(): Map<string, AgentLineage> {
		return new Map(this.loadLineage());
	}

	archiveAgent(
		agentId: string,
		archivedBy: string | null = null,
		now = Date.now(),
	) {
		this.stmt(
			`INSERT INTO agent_archives (agent_id, archived_at, archived_by)
			 VALUES (?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET
			   archived_at = excluded.archived_at,
			   archived_by = excluded.archived_by`,
		).run(agentId, now, archivedBy);
		this.archivesCache?.add(agentId);
		this.viewVersionCounter++;
	}

	unarchiveAgent(agentId: string): boolean {
		const changed =
			this.stmt("DELETE FROM agent_archives WHERE agent_id = ?").run(agentId)
				.changes > 0;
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
		return (
			this.db
				.prepare(
					"SELECT * FROM agent_profiles ORDER BY LOWER(name), updated_at DESC",
				)
				.all() as Row[]
		).map(toProfile);
	}

	getProfile(idOrName: string): AgentProfile | null {
		const key = idOrName.trim();
		if (!key) return null;
		const r = this.db
			.prepare(
				"SELECT * FROM agent_profiles WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1",
			)
			.get(key, key) as Row | undefined;
		return r ? toProfile(r) : null;
	}

	upsertProfile(
		input: Omit<AgentProfile, "id" | "updatedAt"> & { id?: string },
		now = Date.now(),
	): AgentProfile {
		const name = input.name.trim();
		if (!name) throw new Error("Profile name is required.");
		const existingByName = this.db
			.prepare("SELECT id FROM agent_profiles WHERE LOWER(name) = LOWER(?)")
			.get(name) as Row | undefined;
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
		this.db
			.prepare(
				`INSERT INTO agent_profiles
				 (id, name, harness, model, effort, mode, worktree, copy_env, tags, prompt_prefix, setup_cmd, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   name = excluded.name,
				   harness = excluded.harness,
				   model = excluded.model,
				   effort = excluded.effort,
				   mode = excluded.mode,
				   worktree = excluded.worktree,
				   copy_env = excluded.copy_env,
				   tags = excluded.tags,
				   prompt_prefix = excluded.prompt_prefix,
				   setup_cmd = excluded.setup_cmd,
				   updated_at = excluded.updated_at`,
			)
			.run(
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
		if (!key) return false;
		return (
			this.db
				.prepare(
					"DELETE FROM agent_profiles WHERE id = ? OR LOWER(name) = LOWER(?)",
				)
				.run(key, key).changes > 0
		);
	}

	getProjectPrefs(root: string): ProjectPrefs | null {
		const r = this.db
			.prepare("SELECT * FROM project_prefs WHERE root = ?")
			.get(root) as Row | undefined;
		if (!r) return null;
		return {
			root: String(r.root),
			defaultProfileId: (r.default_profile_id as string | null) ?? null,
			copyEnv: Number(r.copy_env) === 1,
			setupCmd: (r.setup_cmd as string | null) ?? null,
			updatedAt: Number(r.updated_at),
		};
	}

	setProjectPrefs(
		prefs: Omit<ProjectPrefs, "updatedAt">,
		now = Date.now(),
	): ProjectPrefs {
		this.db
			.prepare(
				`INSERT INTO project_prefs (root, default_profile_id, copy_env, setup_cmd, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(root) DO UPDATE SET
				   default_profile_id = excluded.default_profile_id,
				   copy_env = excluded.copy_env,
				   setup_cmd = excluded.setup_cmd,
				   updated_at = excluded.updated_at`,
			)
			.run(
				prefs.root,
				prefs.defaultProfileId ?? null,
				prefs.copyEnv ? 1 : 0,
				prefs.setupCmd ?? null,
				now,
			);
		return this.getProjectPrefs(prefs.root)!;
	}

	getAgentControlPolicy(): AgentControlPolicy {
		const v = this.metaGet("agent_control_policy");
		return v === "auto-owned" || v === "deny" ? v : "confirm";
	}

	setAgentControlPolicy(policy: AgentControlPolicy) {
		this.metaSet("agent_control_policy", policy);
	}

	saveCheckpoint(cp: {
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
	}) {
		this.stmt(
			`INSERT OR REPLACE INTO turn_checkpoints
			 (id, agent_id, agent_name, cwd, repo_root, turn_id, event_id, label, ref, commit_sha, tree_sha, head_sha, files_changed, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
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
		const rows = this.stmt(
			`SELECT id, agent_id, agent_name, cwd, repo_root, turn_id, event_id, label, ref, commit_sha, tree_sha, head_sha, files_changed, created_at
			 FROM turn_checkpoints WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?`,
		).all(agentId, limit) as Row[];
		return rows.map(toCheckpoint);
	}

	getCheckpoint(idOrRef: string, agentId?: string) {
		const row = agentId
			? (this.stmt(
					`SELECT id, agent_id, agent_name, cwd, repo_root, turn_id, event_id, label, ref, commit_sha, tree_sha, head_sha, files_changed, created_at
					 FROM turn_checkpoints WHERE (id = ? OR ref = ?) AND agent_id = ? LIMIT 1`,
				).get(idOrRef, idOrRef, agentId) as Row | undefined)
			: (this.stmt(
					`SELECT id, agent_id, agent_name, cwd, repo_root, turn_id, event_id, label, ref, commit_sha, tree_sha, head_sha, files_changed, created_at
					 FROM turn_checkpoints WHERE id = ? OR ref = ? LIMIT 1`,
				).get(idOrRef, idOrRef) as Row | undefined);
		return row ? toCheckpoint(row) : null;
	}

	deleteCheckpoint(id: string) {
		this.stmt("DELETE FROM turn_checkpoints WHERE id = ?").run(id);
	}

	/** Deletes oldest checkpoints beyond `keep`, returning deleted rows for git ref cleanup. */
	pruneCheckpoints(agentId: string, keep = 30) {
		const rows = this.stmt(
			`SELECT id, agent_id, agent_name, cwd, repo_root, turn_id, event_id, label, ref, commit_sha, tree_sha, head_sha, files_changed, created_at
			 FROM turn_checkpoints WHERE agent_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?`,
		).all(agentId, keep) as Row[];
		if (!rows.length) return [];
		const del = this.stmt("DELETE FROM turn_checkpoints WHERE id = ?");
		for (const r of rows) del.run(String(r.id));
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
		this.stmt(
			`INSERT INTO commit_attributions
			 (sha, repo_root, agent_id, agent_name, harness, machine, branch, turn_id, event_id, summary, recorded_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(sha) DO UPDATE SET
			   branch = COALESCE(excluded.branch, commit_attributions.branch),
			   turn_id = COALESCE(excluded.turn_id, commit_attributions.turn_id),
			   event_id = COALESCE(excluded.event_id, commit_attributions.event_id),
			   summary = COALESCE(excluded.summary, commit_attributions.summary)`,
		).run(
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
		const row = cleanRoot
			? (this.stmt(
					`SELECT sha, repo_root, agent_id, agent_name, harness, machine, branch, turn_id, event_id, summary, recorded_at
					 FROM commit_attributions
					 WHERE repo_root = ? AND (sha = ? OR sha LIKE ?)
					 ORDER BY recorded_at DESC LIMIT 1`,
				).get(cleanRoot, cleanSha, `${cleanSha}%`) as Row | undefined)
			: (this.stmt(
					`SELECT sha, repo_root, agent_id, agent_name, harness, machine, branch, turn_id, event_id, summary, recorded_at
					 FROM commit_attributions
					 WHERE sha = ? OR sha LIKE ?
					 ORDER BY recorded_at DESC LIMIT 1`,
				).get(cleanSha, `${cleanSha}%`) as Row | undefined);
		return row ? toAttribution(row) : null;
	}

	listAgentCommits(agentId: string, limit = 20) {
		const rows = this.stmt(
			`SELECT sha, repo_root, agent_id, agent_name, harness, machine, branch, turn_id, event_id, summary, recorded_at
			 FROM commit_attributions WHERE agent_id = ? ORDER BY recorded_at DESC LIMIT ?`,
		).all(agentId, limit) as Row[];
		return rows.map(toAttribution);
	}

	setAgentSummary(agentId: string, summary: string, turnId?: string) {
		const cleanSummary = summary.trim();
		if (!cleanSummary) return;
		this.loadSummariesCache().set(agentId, cleanSummary);
		this.viewVersionCounter++;
		this.stmt(
			`INSERT INTO agent_summaries (agent_id, summary, turn_id, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET
			   summary = excluded.summary,
			   turn_id = COALESCE(excluded.turn_id, agent_summaries.turn_id),
			   updated_at = excluded.updated_at`,
		).run(agentId, cleanSummary, turnId ?? null, Date.now());
	}

	getAgentSummary(agentId: string): string | undefined {
		return this.loadSummariesCache().get(agentId);
	}

	allAgentSummaries(): Map<string, string> {
		return new Map(this.loadSummariesCache());
	}

	private loadSummariesCache(): Map<string, string> {
		if (!this.summariesCache) {
			const map = new Map<string, string>();
			const rows = this.stmt(
				"SELECT agent_id, summary FROM agent_summaries",
			).all() as Row[];
			for (const r of rows) map.set(String(r.agent_id), String(r.summary));
			this.summariesCache = map;
		}
		return this.summariesCache;
	}

	// ------------------------------------------------------------ bus rooms

	upsertRoom(input: {
		slug: string;
		title: string;
		goal?: string | null;
		kind?: RoomKind;
		createdBy: string;
		createdByName: string;
		now?: number;
	}): { room: StoredRoom; created: boolean } {
		const now = input.now ?? Date.now();
		const existing = this.getRoom(input.slug);
		const created = !existing;
		this.stmt(
			`INSERT INTO rooms (slug, title, goal, kind, created_by, created_by_name, archived, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
			 ON CONFLICT(slug) DO UPDATE SET
			   title = CASE WHEN length(excluded.title) > 0 THEN excluded.title ELSE rooms.title END,
			   goal = COALESCE(excluded.goal, rooms.goal),
			   kind = COALESCE(excluded.kind, rooms.kind),
			   archived = 0,
			   updated_at = excluded.updated_at`,
		).run(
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
		patch: {
			title?: string;
			goal?: string | null;
			kind?: RoomKind;
			archived?: boolean;
		},
	): StoredRoom | null {
		const existing = this.getRoom(slug);
		if (!existing) return null;
		const now = Date.now();
		this.stmt(
			`UPDATE rooms
			 SET title = ?, goal = ?, kind = ?, archived = ?, updated_at = ?
			 WHERE slug = ?`,
		).run(
			patch.title !== undefined ? patch.title : existing.title,
			patch.goal !== undefined ? patch.goal : existing.goal,
			patch.kind !== undefined ? patch.kind : existing.kind,
			patch.archived !== undefined
				? patch.archived
					? 1
					: 0
				: existing.archived
					? 1
					: 0,
			now,
			slug,
		);
		return this.getRoom(slug);
	}

	archiveRoom(slug: string, archived = true): StoredRoom | null {
		return this.updateRoom(slug, { archived });
	}

	getRoom(slug: string): StoredRoom | null {
		const row = this.stmt(
			`SELECT slug, title, goal, kind, created_by, created_by_name, archived, created_at, updated_at
			 FROM rooms WHERE slug = ? LIMIT 1`,
		).get(slug) as Row | undefined;
		return row ? toRoom(row) : null;
	}

	listRooms(includeArchived = false): StoredRoom[] {
		const rows = includeArchived
			? (this.stmt(
					`SELECT slug, title, goal, kind, created_by, created_by_name, archived, created_at, updated_at
					 FROM rooms ORDER BY archived ASC, updated_at DESC`,
				).all() as Row[])
			: (this.stmt(
					`SELECT slug, title, goal, kind, created_by, created_by_name, archived, created_at, updated_at
					 FROM rooms WHERE archived = 0 ORDER BY updated_at DESC`,
				).all() as Row[]);
		return rows.map(toRoom);
	}

	upsertRoomMember(input: {
		roomSlug: string;
		memberId: string;
		memberName: string;
		role?: RoomRole;
		joinedAt?: number;
	}) {
		const now = input.joinedAt ?? Date.now();
		this.stmt(
			`INSERT INTO room_members (room_slug, member_id, member_name, role, joined_at, last_read_seq)
			 VALUES (?, ?, ?, ?, ?, 0)
			 ON CONFLICT(room_slug, member_id) DO UPDATE SET
			   member_name = excluded.member_name,
			   role = COALESCE(excluded.role, room_members.role)`,
		).run(
			input.roomSlug,
			input.memberId,
			input.memberName,
			input.role ?? "member",
			now,
		);
	}

	removeRoomMember(roomSlug: string, memberId: string): boolean {
		const info = this.stmt(
			"DELETE FROM room_members WHERE room_slug = ? AND member_id = ?",
		).run(roomSlug, memberId);
		return info.changes > 0;
	}

	getRoomMember(roomSlug: string, memberId: string): RoomMemberInfo | null {
		const row = this.stmt(
			`SELECT room_slug, member_id, member_name, role, joined_at, last_read_seq
			 FROM room_members WHERE room_slug = ? AND member_id = ? LIMIT 1`,
		).get(roomSlug, memberId) as Row | undefined;
		return row ? toRoomMember(row) : null;
	}

	listRoomMembers(roomSlug: string): RoomMemberInfo[] {
		const rows = this.stmt(
			`SELECT room_slug, member_id, member_name, role, joined_at, last_read_seq
			 FROM room_members WHERE room_slug = ? ORDER BY joined_at ASC`,
		).all(roomSlug) as Row[];
		return rows.map(toRoomMember);
	}

	updateRoomMemberReadSeq(roomSlug: string, memberId: string, seq: number) {
		this.stmt(
			`UPDATE room_members SET last_read_seq = MAX(last_read_seq, ?)
			 WHERE room_slug = ? AND member_id = ?`,
		).run(seq, roomSlug, memberId);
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
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const row = this.stmt(
				"SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE room_slug = ?",
			).get(input.roomSlug) as Row | undefined;
			const seq = Number(row?.max_seq ?? 0) + 1;
			const mentions = input.mentions ?? [];
			this.stmt(
				`INSERT INTO room_messages
				 (id, room_slug, seq, from_id, from_name, from_harness, from_kind, body, mentions_json, reply_to, pinned, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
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
			this.stmt("UPDATE rooms SET updated_at = ? WHERE slug = ?").run(
				now,
				input.roomSlug,
			);
			this.db.exec("COMMIT");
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
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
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
		const limit = opts?.limit ?? 100;
		const where = ["room_slug = ?"];
		const params: Array<string | number> = [roomSlug];
		if (opts?.sinceSeq !== undefined) {
			where.push("seq > ?");
			params.push(opts.sinceSeq);
		}
		if (opts?.beforeSeq !== undefined) {
			where.push("seq < ?");
			params.push(opts.beforeSeq);
		}
		if (opts?.pinnedOnly) where.push("pinned = 1");
		const sql = `SELECT id, room_slug, seq, from_id, from_name, from_harness, from_kind, body, mentions_json, reply_to, pinned, created_at
			FROM room_messages WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`;
		const rows = this.stmt(sql).all(...params, limit) as Row[];
		return rows.reverse().map(toRoomMessage);
	}

	getRoomMessage(id: string): RoomMessageInfo | null {
		const row = this.stmt(
			`SELECT id, room_slug, seq, from_id, from_name, from_harness, from_kind, body, mentions_json, reply_to, pinned, created_at
			 FROM room_messages WHERE id = ? LIMIT 1`,
		).get(id) as Row | undefined;
		return row ? toRoomMessage(row) : null;
	}

	setRoomMessagePinned(id: string, pinned: boolean): RoomMessageInfo | null {
		const info = this.stmt(
			"UPDATE room_messages SET pinned = ? WHERE id = ?",
		).run(pinned ? 1 : 0, id);
		if (info.changes === 0) return null;
		const msg = this.getRoomMessage(id);
		if (msg) {
			this.stmt("UPDATE rooms SET updated_at = ? WHERE slug = ?").run(
				Date.now(),
				msg.roomSlug,
			);
		}
		return msg;
	}

	roomCounts(roomSlug: string): {
		memberCount: number;
		messageCount: number;
		pinnedCount: number;
		latestMessage: RoomMessageInfo | null;
	} {
		const mRow = this.stmt(
			"SELECT COUNT(*) AS n FROM room_members WHERE room_slug = ?",
		).get(roomSlug) as Row | undefined;
		const cRow = this.stmt(
			"SELECT COUNT(*) AS n, COALESCE(SUM(pinned), 0) AS p FROM room_messages WHERE room_slug = ?",
		).get(roomSlug) as Row | undefined;
		const latest = this.listRoomMessages(roomSlug, { limit: 1 })[0] ?? null;
		return {
			memberCount: Number(mRow?.n ?? 0),
			messageCount: Number(cRow?.n ?? 0),
			pinnedCount: Number(cRow?.p ?? 0),
			latestMessage: latest,
		};
	}

	// Bus Task Lanes

	createLane(input: {
		slug: string;
		title: string;
		goal: string | null;
		roomSlug: string | null;
		createdBy: string | null;
		now: number;
	}): LaneSummary {
		this.stmt(
			`INSERT INTO lanes (slug, title, goal, room_slug, created_by, created_at, updated_at, archived_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
		).run(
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
		const r = this.stmt("SELECT * FROM lanes WHERE slug = ? LIMIT 1").get(
			slug,
		) as Row | undefined;
		if (!r) return null;
		const counts = this.laneCounts(slug);
		return toLaneSummary(r, counts);
	}

	listLanes(opts: { includeArchived?: boolean } = {}): LaneSummary[] {
		const rows = (
			opts.includeArchived
				? this.stmt("SELECT * FROM lanes ORDER BY updated_at DESC").all()
				: this.stmt(
						"SELECT * FROM lanes WHERE archived_at IS NULL ORDER BY updated_at DESC",
					).all()
		) as Row[];
		return rows.map((r) => toLaneSummary(r, this.laneCounts(String(r.slug))));
	}

	private laneCounts(slug: string): LaneSummary["counts"] {
		const rows = this.stmt(
			"SELECT status, COUNT(*) AS n FROM lane_tasks WHERE lane_slug = ? GROUP BY status",
		).all(slug) as Row[];
		const counts: LaneSummary["counts"] = {
			total: 0,
			pending: 0,
			claimed: 0,
			done: 0,
			failed: 0,
			cancelled: 0,
		};
		for (const r of rows) {
			const n = Number(r.n ?? 0);
			const st = String(r.status) as LaneTaskStatus;
			if (st in counts) counts[st] = n;
			if (st !== "cancelled") counts.total += n;
		}
		return counts;
	}

	addLaneTask(input: {
		id: string;
		laneSlug: string;
		title: string;
		description: string | null;
		priority: number;
		deps: string[];
		files: string[];
		maxAttempts: number;
		now: number;
	}): LaneTaskInfo {
		this.stmt(
			`INSERT INTO lane_tasks
			 (id, lane_slug, title, description, status, priority, deps, files, owner_id, owner_name, lease_until, attempts, max_attempts, result, error, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, NULL, 0, ?, NULL, NULL, ?, ?)`,
		).run(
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
		this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
			input.now,
			input.laneSlug,
		);
		return this.getLaneTask(input.id)!;
	}

	getLaneTask(id: string): LaneTaskInfo | null {
		const r = this.stmt("SELECT * FROM lane_tasks WHERE id = ? LIMIT 1").get(
			id,
		) as Row | undefined;
		return r ? toLaneTask(r) : null;
	}

	listLaneTasks(laneSlug: string): LaneTaskInfo[] {
		const rows = this.stmt(
			"SELECT * FROM lane_tasks WHERE lane_slug = ? ORDER BY priority DESC, created_at ASC, id ASC",
		).all(laneSlug) as Row[];
		return rows.map(toLaneTask);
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
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const rows = (
				laneSlug
					? this.stmt(
							`SELECT id, lane_slug, attempts, max_attempts FROM lane_tasks
							 WHERE lane_slug = ? AND status = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?`,
						).all(laneSlug, now)
					: this.stmt(
							`SELECT id, lane_slug, attempts, max_attempts FROM lane_tasks
							 WHERE status = 'claimed' AND lease_until IS NOT NULL AND lease_until <= ?`,
						).all(now)
			) as Row[];
			for (const r of rows) {
				const id = String(r.id);
				const slug = String(r.lane_slug);
				const attempts = Number(r.attempts);
				const maxAttempts = Number(r.max_attempts);
				if (attempts < maxAttempts) {
					this.stmt(
						`UPDATE lane_tasks
						 SET status = 'pending', owner_id = NULL, owner_name = NULL, lease_until = NULL, updated_at = ?
						 WHERE id = ? AND status = 'claimed'`,
					).run(now, id);
					requeued.push(id);
				} else {
					this.stmt(
						`UPDATE lane_tasks
						 SET status = 'failed', owner_id = NULL, owner_name = NULL, lease_until = NULL,
						     error = COALESCE(error, 'lease expired after max attempts'), updated_at = ?
						 WHERE id = ? AND status = 'claimed'`,
					).run(now, id);
					failed.push(id);
				}
				this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
					now,
					slug,
				);
			}
			this.db.exec("COMMIT");
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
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
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const doneRows = this.stmt(
				"SELECT id FROM lane_tasks WHERE lane_slug = ? AND status = 'done'",
			).all(input.laneSlug) as Row[];
			const doneIds = new Set(doneRows.map((r) => String(r.id)));
			const pending = this.stmt(
				"SELECT * FROM lane_tasks WHERE lane_slug = ? AND status = 'pending' ORDER BY priority DESC, created_at ASC, id ASC",
			).all(input.laneSlug) as Row[];
			const ready = pending.find((r) => {
				const deps = JSON.parse(String(r.deps || "[]")) as string[];
				return deps.every((d) => doneIds.has(d));
			});
			if (!ready) {
				this.db.exec("COMMIT");
				return null;
			}
			const id = String(ready.id);
			const leaseUntil = input.now + input.leaseMs;
			const res = this.stmt(
				`UPDATE lane_tasks
				 SET status = 'claimed', owner_id = ?, owner_name = ?, lease_until = ?,
				     attempts = attempts + 1, updated_at = ?
				 WHERE id = ? AND status = 'pending'`,
			).run(input.ownerId, input.ownerName, leaseUntil, input.now, id);
			this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
				input.now,
				input.laneSlug,
			);
			this.db.exec("COMMIT");
			return res.changes > 0 ? this.getLaneTask(id) : null;
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
	}

	heartbeatLaneTask(
		id: string,
		leaseUntil: number,
		now: number,
	): LaneTaskInfo | null {
		const res = this.stmt(
			"UPDATE lane_tasks SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'claimed'",
		).run(leaseUntil, now, id);
		if (res.changes === 0) return null;
		return this.getLaneTask(id);
	}

	completeLaneTask(
		id: string,
		result: string | null,
		now: number,
	): LaneTaskInfo | null {
		const t = this.getLaneTask(id);
		if (!t) return null;
		const res = this.stmt(
			`UPDATE lane_tasks
			 SET status = 'done', lease_until = NULL, result = ?, error = NULL, updated_at = ?
			 WHERE id = ? AND status IN ('claimed', 'pending')`,
		).run(result, now, id);
		if (res.changes === 0) return null;
		this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
			now,
			t.laneSlug,
		);
		return this.getLaneTask(id);
	}

	failLaneTask(
		id: string,
		error: string | null,
		now: number,
	): LaneTaskInfo | null {
		const t = this.getLaneTask(id);
		if (!t) return null;
		const nextStatus: LaneTaskStatus =
			t.attempts < t.maxAttempts ? "pending" : "failed";
		const res = this.stmt(
			`UPDATE lane_tasks
			 SET status = ?, owner_id = ?, owner_name = ?, lease_until = NULL, error = ?, updated_at = ?
			 WHERE id = ? AND status IN ('claimed', 'pending')`,
		).run(
			nextStatus,
			nextStatus === "pending" ? null : t.ownerId,
			nextStatus === "pending" ? null : t.ownerName,
			error,
			now,
			id,
		);
		if (res.changes === 0) return null;
		this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
			now,
			t.laneSlug,
		);
		return this.getLaneTask(id);
	}

	requeueLaneTask(id: string, now: number): LaneTaskInfo | null {
		const t = this.getLaneTask(id);
		if (!t) return null;
		this.stmt(
			`UPDATE lane_tasks
			 SET status = 'pending', owner_id = NULL, owner_name = NULL, lease_until = NULL,
			     attempts = 0, error = NULL, updated_at = ?
			 WHERE id = ?`,
		).run(now, id);
		this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
			now,
			t.laneSlug,
		);
		return this.getLaneTask(id);
	}

	cancelLaneTask(id: string, now: number): LaneTaskInfo | null {
		const t = this.getLaneTask(id);
		if (!t) return null;
		const res = this.stmt(
			`UPDATE lane_tasks
			 SET status = 'cancelled', lease_until = NULL, updated_at = ?
			 WHERE id = ? AND status != 'done'`,
		).run(now, id);
		if (res.changes === 0) return null;
		this.stmt("UPDATE lanes SET updated_at = ? WHERE slug = ?").run(
			now,
			t.laneSlug,
		);
		return this.getLaneTask(id);
	}

	// Schedules & Heartbeats

	createSchedule(input: {
		id: string;
		name: string;
		kind: ScheduleKind;
		expr: string | null;
		intervalSec: number | null;
		target: string;
		prompt: string;
		skipIfBusy: boolean;
		nextRunAt: number | null;
		createdBy: string | null;
		now: number;
	}): ScheduleInfo {
		this.stmt(
			`INSERT INTO schedules
			 (id, name, kind, expr, interval_sec, target, prompt, skip_if_busy, status, next_run_at, last_run_at, last_status, last_error, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, NULL, ?, ?, ?)`,
		).run(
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
		const r = this.stmt("SELECT * FROM schedules WHERE id = ? LIMIT 1").get(
			id,
		) as Row | undefined;
		return r ? toSchedule(r) : null;
	}

	listSchedules(): ScheduleInfo[] {
		const rows = this.stmt(
			"SELECT * FROM schedules ORDER BY created_at DESC, id ASC",
		).all() as Row[];
		return rows.map(toSchedule);
	}

	listDueSchedules(now: number): ScheduleInfo[] {
		const rows = this.stmt(
			"SELECT * FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
		).all(now) as Row[];
		return rows.map(toSchedule);
	}

	updateSchedule(
		id: string,
		patch: Partial<{
			name: string;
			expr: string | null;
			intervalSec: number | null;
			target: string;
			prompt: string;
			skipIfBusy: boolean;
			status: ScheduleStatus;
			nextRunAt: number | null;
			lastRunAt: number | null;
			lastStatus: ScheduleRunStatus | null;
			lastError: string | null;
		}>,
		now: number,
	): ScheduleInfo | null {
		const existing = this.getSchedule(id);
		if (!existing) return null;
		this.stmt(
			`UPDATE schedules SET
			 name = ?, expr = ?, interval_sec = ?, target = ?, prompt = ?,
			 skip_if_busy = ?, status = ?, next_run_at = ?, last_run_at = ?,
			 last_status = ?, last_error = ?, updated_at = ?
			 WHERE id = ?`,
		).run(
			patch.name ?? existing.name,
			patch.expr !== undefined ? patch.expr : existing.expr,
			patch.intervalSec !== undefined
				? patch.intervalSec
				: existing.intervalSec,
			patch.target ?? existing.target,
			patch.prompt ?? existing.prompt,
			(patch.skipIfBusy ?? existing.skipIfBusy) ? 1 : 0,
			patch.status ?? existing.status,
			patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
			patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
			patch.lastStatus !== undefined ? patch.lastStatus : existing.lastStatus,
			patch.lastError !== undefined ? patch.lastError : existing.lastError,
			now,
			id,
		);
		return this.getSchedule(id);
	}

	deleteSchedule(id: string): boolean {
		const res = this.stmt("DELETE FROM schedules WHERE id = ?").run(id);
		return res.changes > 0;
	}

	recordScheduleRun(input: {
		id: string;
		scheduleId: string;
		startedAt: number;
		finishedAt: number | null;
		status: ScheduleRunStatus;
		detail: string | null;
	}): ScheduleRunInfo {
		this.stmt(
			`INSERT INTO schedule_runs (id, schedule_id, started_at, finished_at, status, detail)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		).run(
			input.id,
			input.scheduleId,
			input.startedAt,
			input.finishedAt,
			input.status,
			input.detail,
		);
		return {
			id: input.id,
			scheduleId: input.scheduleId,
			startedAt: input.startedAt,
			finishedAt: input.finishedAt,
			status: input.status,
			detail: input.detail,
		};
	}

	listScheduleRuns(scheduleId: string, limit = 25): ScheduleRunInfo[] {
		const rows = this.stmt(
			"SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?",
		).all(scheduleId, limit) as Row[];
		return rows.map((r) => ({
			id: String(r.id),
			scheduleId: String(r.schedule_id),
			startedAt: Number(r.started_at),
			finishedAt: r.finished_at !== null ? Number(r.finished_at) : null,
			status: String(r.status) as ScheduleRunStatus,
			detail: r.detail !== null ? String(r.detail) : null,
		}));
	}

	// Durable Workflows

	recordWorkflowRun(input: {
		id: string;
		name: string;
		args: Record<string, unknown>;
		status: WorkflowRunInfo["status"];
		exitCode: number | null;
		stdout: string;
		stderr: string;
		startedAt: number;
		finishedAt: number | null;
		triggeredBy: string | null;
	}): WorkflowRunInfo {
		this.stmt(
			`INSERT INTO workflow_runs (id, name, args, status, exit_code, stdout, stderr, started_at, finished_at, triggered_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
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
		const cur = this.stmt(
			"SELECT * FROM workflow_runs WHERE id = ? LIMIT 1",
		).get(id) as Row | undefined;
		if (!cur) return null;
		const parsed = toWorkflowRun(cur);
		this.stmt(
			`UPDATE workflow_runs SET status = ?, exit_code = ?, stdout = ?, stderr = ?, finished_at = ? WHERE id = ?`,
		).run(
			patch.status ?? parsed.status,
			patch.exitCode !== undefined ? patch.exitCode : parsed.exitCode,
			patch.stdout !== undefined ? patch.stdout : parsed.stdout,
			patch.stderr !== undefined ? patch.stderr : parsed.stderr,
			patch.finishedAt !== undefined ? patch.finishedAt : parsed.finishedAt,
			id,
		);
		const next = this.stmt(
			"SELECT * FROM workflow_runs WHERE id = ? LIMIT 1",
		).get(id) as Row;
		return toWorkflowRun(next);
	}

	listWorkflowRuns(name?: string, limit = 25): WorkflowRunInfo[] {
		const rows = (
			name
				? this.stmt(
						"SELECT * FROM workflow_runs WHERE name = ? ORDER BY started_at DESC LIMIT ?",
					).all(name, limit)
				: this.stmt(
						"SELECT * FROM workflow_runs ORDER BY started_at DESC LIMIT ?",
					).all(limit)
		) as Row[];
		return rows.map(toWorkflowRun);
	}

	// Universal HITL & Command Guardrails

	createHitlRequest(input: {
		id: string;
		messageId: string;
		agentId: string;
		agentName: string;
		kind: HitlKind;
		title: string | null;
		body: string;
		payload: HitlPayload;
		createdAt: number;
	}): HitlRequestInfo {
		this.writes++;
		this.stmt(
			`INSERT INTO hitl_requests (id, message_id, agent_id, agent_name, kind, title, body, payload_json, status, answer_json, created_at, answered_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
		).run(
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
		const r = this.stmt("SELECT * FROM hitl_requests WHERE id = ? LIMIT 1").get(
			id,
		) as Row | undefined;
		return r ? toHitlRequest(r) : null;
	}

	getHitlByMessage(messageId: string): HitlRequestInfo | null {
		const r = this.stmt(
			"SELECT * FROM hitl_requests WHERE message_id = ? LIMIT 1",
		).get(messageId) as Row | undefined;
		return r ? toHitlRequest(r) : null;
	}

	listHitlRequests(
		opts: { status?: HitlStatus; agentId?: string; limit?: number } = {},
	): HitlRequestInfo[] {
		const clauses: string[] = [];
		const params: (string | number)[] = [];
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
		params.push(lim);
		const rows = this.stmt(
			`SELECT * FROM hitl_requests ${where} ORDER BY created_at DESC LIMIT ?`,
		).all(...params) as Row[];
		return rows.map(toHitlRequest);
	}

	latestPendingHitlForAgent(agentId: string): HitlRequestInfo | null {
		const r = this.stmt(
			"SELECT * FROM hitl_requests WHERE agent_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
		).get(agentId) as Row | undefined;
		return r ? toHitlRequest(r) : null;
	}

	resolveHitlRequest(
		id: string,
		status: Exclude<HitlStatus, "pending">,
		answer: HitlAnswer | null,
		answeredAt: number,
	): HitlRequestInfo | null {
		const res = this.stmt(
			"UPDATE hitl_requests SET status = ?, answer_json = ?, answered_at = ? WHERE id = ? AND status = 'pending'",
		).run(status, answer ? JSON.stringify(answer) : null, answeredAt, id);
		if (res.changes === 0) return null;
		this.writes++;
		return this.getHitlRequest(id);
	}

	listCommandRules(): CommandRule[] {
		const rows = this.stmt(
			"SELECT * FROM command_rules ORDER BY created_at ASC, id ASC",
		).all() as Row[];
		return rows.map(toCommandRule);
	}

	upsertCommandRule(rule: CommandRule): CommandRule {
		this.writes++;
		this.stmt(
			`INSERT INTO command_rules (id, pattern, match_type, action, reason, enabled, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   pattern = excluded.pattern,
			   match_type = excluded.match_type,
			   action = excluded.action,
			   reason = excluded.reason,
			   enabled = excluded.enabled,
			   updated_at = excluded.updated_at`,
		).run(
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
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.stmt("DELETE FROM command_rules").run();
			const ins = this.stmt(
				`INSERT INTO command_rules (id, pattern, match_type, action, reason, enabled, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			for (const r of rules) {
				ins.run(
					r.id,
					r.pattern,
					r.match,
					r.action,
					r.reason,
					r.enabled ? 1 : 0,
					r.createdAt,
					r.updatedAt,
				);
			}
			this.db.exec("COMMIT");
		} catch (e) {
			try {
				this.db.exec("ROLLBACK");
			} catch {}
			throw e;
		}
		return this.listCommandRules();
	}

	deleteCommandRule(id: string): boolean {
		this.writes++;
		const r = this.stmt("DELETE FROM command_rules WHERE id = ?").run(id);
		return Number(r.changes) > 0;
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
	const rawKind = String(r.kind ?? "room");
	const kind: RoomKind =
		rawKind === "swarm" || rawKind === "committee" ? rawKind : "room";
	return {
		slug: String(r.slug),
		title: String(r.title),
		goal: r.goal !== null ? String(r.goal) : null,
		kind,
		createdBy: String(r.created_by),
		createdByName: String(r.created_by_name),
		archived: Number(r.archived) === 1,
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}

function toRoomMember(r: Row): RoomMemberInfo {
	const rawRole = String(r.role ?? "member");
	const role: RoomRole =
		rawRole === "coordinator" ||
		rawRole === "worker" ||
		rawRole === "verifier" ||
		rawRole === "monitor" ||
		rawRole === "operator"
			? rawRole
			: "member";
	return {
		roomSlug: String(r.room_slug),
		memberId: String(r.member_id),
		memberName: String(r.member_name),
		role,
		joinedAt: Number(r.joined_at),
		lastReadSeq: Number(r.last_read_seq),
	};
}

function toRoomMessage(r: Row): RoomMessageInfo {
	const rawFromKind = String(r.from_kind ?? "agent");
	const fromKind: "agent" | "operator" | "system" =
		rawFromKind === "operator" || rawFromKind === "system"
			? rawFromKind
			: "agent";
	return {
		id: String(r.id),
		roomSlug: String(r.room_slug),
		seq: Number(r.seq),
		fromId: String(r.from_id),
		fromName: String(r.from_name),
		fromHarness: r.from_harness !== null ? String(r.from_harness) : null,
		fromKind,
		body: String(r.body),
		mentions: JSON.parse(String(r.mentions_json || "[]")) as string[],
		replyTo: r.reply_to !== null ? String(r.reply_to) : null,
		pinned: Number(r.pinned) === 1,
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
		...(r.turn_id !== null && { turnId: String(r.turn_id) }),
		...(r.event_id !== null && { eventId: String(r.event_id) }),
		...(r.label !== null && { label: String(r.label) }),
		ref: String(r.ref),
		commitSha: String(r.commit_sha),
		treeSha: String(r.tree_sha),
		...(r.head_sha !== null && { headSha: String(r.head_sha) }),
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
		...(r.branch !== null && { branch: String(r.branch) }),
		...(r.turn_id !== null && { turnId: String(r.turn_id) }),
		...(r.event_id !== null && { eventId: String(r.event_id) }),
		...(r.summary !== null && { summary: String(r.summary) }),
		recordedAt: Number(r.recorded_at),
	};
}

function toProfile(r: Row): AgentProfile {
	return {
		id: String(r.id),
		name: String(r.name),
		harness: (r.harness as string | null) ?? null,
		model: (r.model as string | null) ?? null,
		effort: (r.effort as string | null) ?? null,
		mode: (r.mode as string | null) ?? null,
		worktree: Number(r.worktree) === 1,
		copyEnv: Number(r.copy_env) === 1,
		tags: JSON.parse(String(r.tags || "[]")) as string[],
		promptPrefix: (r.prompt_prefix as string | null) ?? null,
		setupCmd: (r.setup_cmd as string | null) ?? null,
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
		targetIds: JSON.parse(String(r.target_ids)) as string[],
		attempts: Number(r.attempts),
		nextAttemptAt: Number(r.next_attempt_at),
		lastError: (r.last_error as string | null) ?? null,
		createdAt: Number(r.created_at),
		expiresAt: Number(r.expires_at),
		sender: (r.sender as string | null) ?? null,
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
		goal: r.goal !== null ? String(r.goal) : null,
		roomSlug: r.room_slug !== null ? String(r.room_slug) : null,
		createdBy: r.created_by !== null ? String(r.created_by) : null,
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
		archivedAt: r.archived_at !== null ? Number(r.archived_at) : null,
		counts,
	};
}

function toLaneTask(r: Row): LaneTaskInfo {
	const raw = String(r.status ?? "pending");
	const status: LaneTaskStatus =
		raw === "claimed" ||
		raw === "done" ||
		raw === "failed" ||
		raw === "cancelled"
			? raw
			: "pending";
	return {
		id: String(r.id),
		laneSlug: String(r.lane_slug),
		title: String(r.title),
		description: r.description !== null ? String(r.description) : null,
		status,
		priority: Number(r.priority ?? 0),
		deps: JSON.parse(String(r.deps || "[]")) as string[],
		files: JSON.parse(String(r.files || "[]")) as string[],
		ownerId: r.owner_id !== null ? String(r.owner_id) : null,
		ownerName: r.owner_name !== null ? String(r.owner_name) : null,
		leaseUntil: r.lease_until !== null ? Number(r.lease_until) : null,
		attempts: Number(r.attempts ?? 0),
		maxAttempts: Number(r.max_attempts ?? 3),
		result: r.result !== null ? String(r.result) : null,
		error: r.error !== null ? String(r.error) : null,
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}

function toSchedule(r: Row): ScheduleInfo {
	const rawKind = String(r.kind ?? "cron");
	const kind: ScheduleKind = rawKind === "heartbeat" ? "heartbeat" : "cron";
	const rawStatus = String(r.status ?? "active");
	const status: ScheduleStatus = rawStatus === "paused" ? "paused" : "active";
	const rawLast = r.last_status !== null ? String(r.last_status) : null;
	const lastStatus: ScheduleRunStatus | null =
		rawLast === "ok" || rawLast === "skipped" || rawLast === "error"
			? rawLast
			: null;
	return {
		id: String(r.id),
		name: String(r.name),
		kind,
		expr: r.expr !== null ? String(r.expr) : null,
		intervalSec: r.interval_sec !== null ? Number(r.interval_sec) : null,
		target: String(r.target),
		prompt: String(r.prompt),
		skipIfBusy: Number(r.skip_if_busy ?? 1) === 1,
		status,
		nextRunAt: r.next_run_at !== null ? Number(r.next_run_at) : null,
		lastRunAt: r.last_run_at !== null ? Number(r.last_run_at) : null,
		lastStatus,
		lastError: r.last_error !== null ? String(r.last_error) : null,
		createdBy: r.created_by !== null ? String(r.created_by) : null,
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}

function toWorkflowRun(r: Row): WorkflowRunInfo {
	const rawStatus = String(r.status ?? "running");
	const status: WorkflowRunInfo["status"] =
		rawStatus === "ok" || rawStatus === "error" || rawStatus === "timeout"
			? rawStatus
			: "running";
	let args: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(String(r.args || "{}")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			args = parsed as Record<string, unknown>;
	} catch {}
	return {
		id: String(r.id),
		name: String(r.name),
		args,
		status,
		exitCode: r.exit_code !== null ? Number(r.exit_code) : null,
		stdout: String(r.stdout ?? ""),
		stderr: String(r.stderr ?? ""),
		startedAt: Number(r.started_at),
		finishedAt: r.finished_at !== null ? Number(r.finished_at) : null,
		triggeredBy: r.triggered_by !== null ? String(r.triggered_by) : null,
	};
}

function toHitlRequest(r: Row): HitlRequestInfo {
	const rawKind = String(r.kind ?? "choices");
	const kind: HitlKind =
		rawKind === "visual" || rawKind === "secret" ? rawKind : "choices";
	const rawStatus = String(r.status ?? "pending");
	const status: HitlStatus =
		rawStatus === "answered" ||
		rawStatus === "dismissed" ||
		rawStatus === "expired"
			? rawStatus
			: "pending";
	const payload = JSON.parse(String(r.payload_json)) as HitlPayload;
	const answer =
		typeof r.answer_json === "string" && r.answer_json
			? (JSON.parse(r.answer_json) as HitlAnswer)
			: null;
	return {
		id: String(r.id),
		messageId: String(r.message_id),
		agentId: String(r.agent_id),
		agentName: String(r.agent_name),
		kind,
		title: r.title !== null ? String(r.title) : null,
		body: String(r.body),
		payload,
		status,
		answer,
		createdAt: Number(r.created_at),
		answeredAt: r.answered_at !== null ? Number(r.answered_at) : null,
	};
}

function toCommandRule(r: Row): CommandRule {
	const rawMatch = String(r.match_type ?? "prefix");
	const match: CommandRuleMatch =
		rawMatch === "regex" || rawMatch === "contains" ? rawMatch : "prefix";
	const rawAction = String(r.action ?? "confirm");
	const action: CommandRuleAction =
		rawAction === "deny" || rawAction === "allow" ? rawAction : "confirm";
	return {
		id: String(r.id),
		pattern: String(r.pattern),
		match,
		action,
		reason: r.reason !== null ? String(r.reason) : null,
		enabled: Number(r.enabled ?? 1) === 1,
		createdAt: Number(r.created_at),
		updatedAt: Number(r.updated_at),
	};
}
