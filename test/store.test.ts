import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, Store } from "../src/store.ts";
import type { Message } from "../src/types.ts";

const { DatabaseSync } = createRequire(import.meta.url)(
	"node:sqlite",
) as typeof import("node:sqlite");

test("loading SQLite preserves application warning handlers", () => {
	const store = new URL("../src/store.ts", import.meta.url);
	const script = `
		const original = process.emitWarning;
		await import(${JSON.stringify(store.href)});
		if (process.emitWarning !== original) throw new Error("warning handler replaced");
	`;
	const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
	expect(run.stderr).toBe("");
	expect(run.status).toBe(0);
});

/** The 1.x schema, frozen here: what every existing install has on disk. */
const SCHEMA_1X = `
PRAGMA journal_mode = WAL;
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
INSERT INTO messages VALUES ('m1', 't1', 'pi:a', 'pi@x', 'pi@y', 'hello', 'normal', NULL, 1, 1000);
INSERT INTO messages VALUES ('m2', 't1', 'pi:b', 'pi@y', 'pi@x', 'hi back', 'fyi', 'm1', 0, 2000);
INSERT INTO receipts VALUES ('m1', 'pi:b', 'pi@y', 'replied', 'extension', NULL, 1500);
INSERT INTO receipts VALUES ('m2', 'pi:a', 'pi@x', 'queued', NULL, NULL, 2000);
INSERT INTO identities VALUES ('pi:a', 'pi@x', '["workstream:auth"]', 'fixing login', 'hold', 900);
`;

const dirs: string[] = [];
function tempDb() {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-store-"));
	dirs.push(dir);
	return join(dir, "pulsar.db");
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tables(store: Store): string[] {
	return (
		store.db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all() as Array<{ name: string }>
	).map((r) => r.name);
}

const message = (over: Partial<Message> = {}): Message => ({
	id: "m1",
	threadId: "t1",
	fromId: "pi:a",
	fromName: "pi@x",
	to: "*",
	body: "first",
	priority: "normal",
	replyTo: null,
	expectReply: false,
	createdAt: 1000,
	...over,
});

describe("migrations", () => {
	test("a push subscription from before command alerts defaults to off", () => {
		const path = tempDb();
		const before = new Store(path);
		before.db.exec(`
			ALTER TABLE push_subscriptions DROP COLUMN command_approvals;
			INSERT INTO push_subscriptions (endpoint, p256dh, auth, login, created_at, previews)
			VALUES ('https://web.push.apple.com/old', 'key', 'secret', 'owner', 0, 0);
			PRAGMA user_version = 24;
		`);
		before.close();
		const after = new Store(path);
		expect(
			after.db
				.prepare("SELECT previews, command_approvals FROM push_subscriptions")
				.get(),
		).toMatchObject({
			previews: 0,
			command_approvals: 0,
		});
		after.close();
	});

	test("migrates queued retries without treating inbox and expiry deadlines as retries", () => {
		const path = tempDb();
		const before = new Store(path);
		before.addMessage(message());
		before.db.exec(`
			ALTER TABLE receipts DROP COLUMN queued_action;
			INSERT INTO receipts (message_id, agent_id, agent_name, state, attempt, detail, updated_at, due_at) VALUES
			('m1','first','a','queued',1,'push failed, waits in the inbox: offline',1,1000),
			('m1','failed','b','queued',2,'push failed, waits in the inbox: offline',1,50),
			('m1','declined','c','queued',2,'declined for now (busy); retry 2 of 5',1,50),
			('m1','inbox','d','queued',2,'no push path: waits in the inbox',1,1000);
			PRAGMA user_version = 25;
		`);
		before.close();
		const after = new Store(path);
		try {
			for (const [id, action] of [
				["first", "wait"],
				["failed", "retry"],
				["declined", "retry"],
				["inbox", "wait"],
			] as const)
				expect(after.queueFor(id)[0]?.queuedAction).toBe(action);
		} finally {
			after.close();
		}
	});

	test("old remote completions preserve their pending reply after upgrade", () => {
		const path = tempDb();
		const before = new Store(path);
		before.addMessage(message());
		before.db.exec(`
			ALTER TABLE receipts DROP COLUMN ordered_done;
			INSERT INTO receipts (message_id, agent_id, agent_name, state, updated_at)
			VALUES ('m1', 'peer/pi:ledger', 'ledger', 'done', 1);
			PRAGMA user_version = 28;
		`);
		before.close();
		const after = new Store(path);
		try {
			const receipt = after.receipt("m1", "peer/pi:ledger");
			expect(receipt?.state).toBe("done");
			expect(receipt?.orderedDone).toBeUndefined();
		} finally {
			after.close();
		}
	});

	test("a 1.x database migrates to the current version with its data intact", () => {
		const path = tempDb();
		const old = new DatabaseSync(path);
		old.exec(SCHEMA_1X);
		expect(
			(old.prepare("PRAGMA user_version").get() as { user_version: number })
				.user_version,
		).toBe(0);
		old.close();

		const store = new Store(path);
		expect(SCHEMA_VERSION).toBe(36);
		expect(
			store.db.prepare("SELECT poll FROM search_state LIMIT 1").get(),
		).toBeUndefined();
		expect(
			store.db.prepare("SELECT COUNT(*) AS n FROM usage_native_responses").get()
				?.n,
		).toBe(0);
		expect(store.version()).toBe(SCHEMA_VERSION);
		expect(store.getMessage("m1")).toEqual({
			id: "m1",
			threadId: "t1",
			fromId: "pi:a",
			fromName: "pi@x",
			to: "pi@y",
			body: "hello",
			priority: "normal",
			replyTo: null,
			expectReply: true,
			createdAt: 1000,
		});
		expect(store.repliesTo("m1").map((m) => m.id)).toEqual(["m2"]);
		expect(store.receiptsFor("m1")[0]?.state).toBe("replied");
		expect(store.unread("pi:a").map((m) => m.id)).toEqual(["m2"]);
		expect(store.loadIdentity("pi:a")).toEqual({
			name: "pi@x",
			tags: ["workstream:auth"],
			activity: "fixing login",
			inbound: "hold",
		});
		// New columns: received_at backfilled from created_at, no origin.
		expect(
			store.db
				.prepare(
					"SELECT id, origin_machine, received_at FROM messages ORDER BY id",
				)
				.all(),
		).toEqual([
			{ id: "m1", origin_machine: null, received_at: 1000 },
			{ id: "m2", origin_machine: null, received_at: 2000 },
		]);
		expect(tables(store)).toEqual(
			expect.arrayContaining([
				"meta",
				"outbox",
				"peers",
				"passkeys",
				"approvals",
				"audit",
			]),
		);
		const id = store.machineId();
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		store.close();

		const again = new Store(path);
		expect(again.version()).toBe(SCHEMA_VERSION);
		expect(again.machineId()).toBe(id);
		expect(again.getMessage("m2")?.body).toBe("hi back");
		again.close();
	});

	test("schema 17 usage keeps existing counts and initializes new input fields", () => {
		const path = tempDb();
		const before = new Store(path);
		before.db.exec(`ALTER TABLE usage_hourly DROP COLUMN cache_write_unspecified;
			ALTER TABLE usage_hourly DROP COLUMN input_unspecified;
			INSERT INTO usage_hourly (hour,harness,model,project,session,cache_write_5m,cache_write_1h,records)
				VALUES (123,'claude','sonnet','','existing',5,7,1);
			PRAGMA user_version=17;`);
		before.close();
		const after = new Store(path);
		try {
			expect(after.version()).toBe(SCHEMA_VERSION);
			expect(
				after.db
					.prepare(
						"SELECT cache_write_5m,cache_write_1h,cache_write_unspecified,input_unspecified FROM usage_hourly",
					)
					.get(),
			).toMatchObject({
				cache_write_5m: 5,
				cache_write_1h: 7,
				cache_write_unspecified: 0,
				input_unspecified: 0,
			});
		} finally {
			after.close();
		}
	});

	test("hot reads use their indexes (queued receipts, replies)", () => {
		const store = new Store(":memory:");
		const plan = (sql: string) =>
			JSON.stringify(store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all());
		expect(
			plan(
				"SELECT agent_id FROM receipts WHERE state = 'queued' GROUP BY agent_id HAVING COUNT(*) >= 5",
			),
		).toContain("receipts_queued");
		expect(
			plan(
				"SELECT * FROM messages WHERE reply_to = 'x' ORDER BY created_at ASC",
			),
		).toContain("messages_reply_to");
		store.close();
	});

	test("a fresh database starts at the current version", () => {
		const store = new Store(tempDb());
		expect(store.version()).toBe(SCHEMA_VERSION);
		expect(tables(store)).toEqual(
			expect.arrayContaining(["messages", "receipts", "identities", "meta"]),
		);
		expect(store.machineId()).toBeString();
		store.close();
	});

	test("ensure steps repair a database that skipped them (any merge order)", () => {
		const path = tempDb();
		const first = new Store(path);
		// As if the version moved past step 3 before step 3 existed (merge order).
		first.db.exec("DROP TABLE fed_tracking");
		first.db.exec("ALTER TABLE outbox DROP COLUMN sender");
		first.close();
		const again = new Store(path);
		expect(again.version()).toBe(SCHEMA_VERSION);
		const cols = (
			again.db.prepare("PRAGMA table_info(outbox)").all() as { name: string }[]
		).map((c) => c.name);
		expect(cols).toContain("sender");
		expect(again.tracked(Date.now())).toEqual([]);
		again.close();
		// Idempotent: a third open changes nothing.
		new Store(path).close();
	});

	test("two stores opening one file agree on the machine id", () => {
		const path = tempDb();
		const a = new Store(path);
		const b = new Store(path);
		expect(b.machineId()).toBe(a.machineId());
		expect(b.version()).toBe(SCHEMA_VERSION);
		a.close();
		b.close();
	});

	test("a newer database is left alone", () => {
		const path = tempDb();
		const first = new Store(path);
		first.db.exec("PRAGMA user_version = 99");
		first.close();
		const store = new Store(path);
		expect(store.version()).toBe(99);
		store.close();
	});
});

describe("idempotent messages", () => {
	test("adding the same id again is a no-op", () => {
		const store = new Store(":memory:");
		expect(store.addMessage(message())).toBe(true);
		expect(store.addMessage(message({ body: "second copy" }))).toBe(false);
		expect(store.getMessage("m1")?.body).toBe("first");
		expect(
			(
				store.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as {
					n: number;
				}
			).n,
		).toBe(1);
		store.close();
	});

	test("restart preserves uncertain native submissions without replay", () => {
		const path = tempDb();
		const before = new Store(path);
		before.addMessage(message());
		const cases = [
			["agy:a", "native-wake", "sent", "unknown"],
			["agy:a/sub:b", "native-hook", "sent", "unknown"],
			["agy:c", "native-wake", "queued", "queued"],
			["peer/agy:a", "native-wake", "sent", "sent"],
			["peer/agy:a/sub:b", "native-hook", "sent", "sent"],
			["pi:a", "extension", "sent", "sent"],
		] as const;
		for (const [agentId, via, state] of cases) {
			before.setReceipt({
				messageId: "m1",
				agentId,
				agentName: agentId,
				state,
				via,
				detail: null,
				updatedAt: 1000,
			});
		}
		before.close();
		const after = new Store(path);
		after.recoverNativeHookReceipts();
		for (const [agentId, , , expected] of cases) {
			expect(after.receipt("m1", agentId)?.state).toBe(expected);
			if (expected === "unknown") expect(after.unread(agentId)).toBeEmpty();
		}
		after.close();
	});

	test("old attempts cannot undo retries and only a current confirmation can settle unknown", () => {
		const store = new Store(":memory:");
		try {
			const receipt = {
				messageId: "m1",
				agentId: "peer/pi:a",
				agentName: "a",
				state: "queued" as const,
				via: "pool",
				detail: null,
				updatedAt: 10,
			};
			expect(store.setReceipt({ ...receipt, attempt: 2 })).toBe(true);
			expect(
				store.setReceipt({
					...receipt,
					state: "nacked",
					attempt: 1,
					updatedAt: 20,
				}),
			).toBe(false);
			expect(store.setReceipt(receipt)).toBe(true);
			expect(store.setReceipt(receipt)).toBe(true);
			expect(store.receipt("m1", receipt.agentId)).toMatchObject({
				state: "queued",
				attempt: 2,
			});
			expect(
				store.setReceipt({
					...receipt,
					state: "unknown",
					attempt: 2,
					updatedAt: 25,
				}),
			).toBe(true);
			expect(
				store.setReceipt({
					...receipt,
					state: "delivered",
					attempt: 1,
					updatedAt: 30,
				}),
			).toBe(false);
			expect(
				store.setReceipt({
					...receipt,
					state: "delivered",
					attempt: 2,
					updatedAt: 24,
				}),
			).toBe(false);
			expect(
				store.setReceipt({
					...receipt,
					state: "delivered",
					attempt: 2,
					updatedAt: 30,
				}),
			).toBe(true);
			expect(store.receipt("m1", receipt.agentId)).toMatchObject({
				state: "delivered",
				attempt: 2,
				updatedAt: 30,
			});
		} finally {
			store.close();
		}
	});

	test("a provider reservation survives restart and accepts only exact late confirmation", () => {
		const path = tempDb();
		const before = new Store(path);
		before.addMessage(message());
		const r = {
			messageId: "m1",
			agentId: "codex:a",
			agentName: "a",
			state: "queued" as const,
			via: null,
			detail: null,
			updatedAt: Date.now(),
		};
		const exact = { threadId: "thread-a", inputId: "input-a" };
		before.setReceipt(r);
		expect(before.reserveProviderDelivery("m1", r.agentId, exact)).toBe(true);
		expect(before.reserveProviderDelivery("m1", r.agentId, exact)).toBe(false);
		before.close();
		const after = new Store(path);
		after.recoverNativeHookReceipts();
		expect(after.receipt("m1", r.agentId)?.state).toBe("unknown");
		expect(after.unread(r.agentId)).toEqual([]);
		expect(after.setReceipt({ ...r, attempt: 2 })).toBe(false);
		const [pending] = after.dueProviderDeliveries(Date.now() + 20_000);
		expect(pending?.identity).toEqual(exact);
		expect(
			after.confirmProviderDelivery(
				r,
				{ ...exact, inputId: "input-other" },
				Date.now(),
			),
		).toBe(false);
		expect(
			after.confirmProviderDelivery(
				{ ...r, agentId: "codex:other" },
				exact,
				Date.now(),
			),
		).toBe(false);
		expect(after.confirmProviderDelivery(r, exact, Date.now())).toBe(true);
		expect(after.receipt("m1", r.agentId)?.state).toBe("delivered");
		after.close();
	});

	test("a peer's copy records its origin and arrival", () => {
		const store = new Store(":memory:");
		store.addMessage(message({ id: "m9" }), {
			originMachine: "machine-2",
			receivedAt: 5000,
		});
		expect(
			store.db
				.prepare("SELECT origin_machine, received_at FROM messages")
				.get(),
		).toEqual({ origin_machine: "machine-2", received_at: 5000 });
		store.close();
	});
});

describe("file modes", () => {
	const mode = (p: string) => statSync(p).mode & 0o777;

	test.skipIf(process.platform === "win32")(
		"secure() makes the database, its WAL and -shm 0600; SQLite makes new ones the same",
		async () => {
			const path = tempDb();
			const store = new Store(path);
			store.audit({
				at: 1,
				principal: "t",
				op: "x",
				target: null,
				detail: null,
				ok: true,
			});
			for (const s of ["", "-wal", "-shm"]) {
				expect(existsSync(`${path}${s}`)).toBe(true);
				chmodSync(`${path}${s}`, 0o644);
			}
			await store.secure();
			try {
				for (const s of ["", "-wal", "-shm"])
					expect(mode(`${path}${s}`)).toBe(0o600);
			} finally {
				store.db.close();
			}
			// Closing checkpoints and removes the WAL; the next open makes it anew.
			rmSync(`${path}-wal`, { force: true });
			rmSync(`${path}-shm`, { force: true });
			const again = new Store(path);
			try {
				again.audit({
					at: 2,
					principal: "t",
					op: "y",
					target: null,
					detail: null,
					ok: true,
				});
				for (const s of ["", "-wal", "-shm"])
					expect(mode(`${path}${s}`)).toBe(0o600);
			} finally {
				again.db.close();
			}
		},
	);

	test("secure() on a database without WAL files yet, or in memory, does not throw", async () => {
		await new Store(":memory:").secure();
		const path = tempDb();
		const store = new Store(path);
		store.db.close();
		rmSync(`${path}-wal`, { force: true });
		rmSync(`${path}-shm`, { force: true });
		const reopened = new Store(path);
		try {
			await reopened.secure();
			if (process.platform !== "win32") expect(mode(path)).toBe(0o600);
		} finally {
			reopened.db.close();
		}
	});
});

describe("store observatory tables (lineage, archives, profiles, prefs, policy)", () => {
	test("stores and queries lineage, archives, profiles, project prefs, and control policy", () => {
		const store = new Store(":memory:");
		try {
			expect(store.getAgentControlPolicy()).toBe("confirm");
			store.setAgentControlPolicy("auto-owned");
			expect(store.getAgentControlPolicy()).toBe("auto-owned");

			store.setLineage("pi:child", "pi:root", "spawn");
			store.setLineage("pi:grandchild", "pi:child", "fork");
			expect(store.getLineage("pi:child")).toEqual({
				parentId: "pi:root",
				kind: "spawn",
			});
			expect(store.lineageChildren("pi:root")).toEqual(["pi:child"]);
			expect(store.isDescendantAgent("pi:root", "pi:grandchild")).toBe(true);
			expect(store.isDescendantAgent("pi:grandchild", "pi:root")).toBe(false);

			store.archiveAgent("pi:child", "operator");
			expect(store.isArchived("pi:child")).toBe(true);
			expect([...store.archivedAgentIds()]).toEqual(["pi:child"]);
			expect(store.unarchiveAgent("pi:child")).toBe(true);
			expect(store.isArchived("pi:child")).toBe(false);

			const prof = store.upsertProfile({
				name: "Backend Fast",
				harness: "claude",
				model: "sonnet",
				effort: "medium",
				mode: "auto",
				worktree: true,
				copyEnv: true,
				tags: ["role:backend", "lang:ts"],
				promptPrefix: "Run tests first.",
				setupCmd: "bun install",
			});
			expect(store.getProfile("backend fast")?.id).toBe(prof.id);
			expect(store.listProfiles()).toHaveLength(1);
			expect(store.deleteProfile(prof.id)).toBe(true);
			expect(store.listProfiles()).toEqual([]);

			store.setProjectPrefs({
				root: "/tmp/repo",
				defaultProfileId: null,
				copyEnv: false,
				setupCmd: "make setup",
			});
			expect(store.getProjectPrefs("/tmp/repo")).toMatchObject({
				copyEnv: false,
				setupCmd: "make setup",
			});
		} finally {
			store.close();
		}
	});
});
