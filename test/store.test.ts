import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, Store } from "../src/store.ts";
import type { Message } from "../src/types.ts";

const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite"),
	SCHEMA_1X = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, from_id TEXT NOT NULL, from_name TEXT NOT NULL, to_spec TEXT NOT NULL, body TEXT NOT NULL, priority TEXT NOT NULL, reply_to TEXT, expect_reply INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (message_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, state TEXT NOT NULL, via TEXT, detail TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (message_id, agent_id));
CREATE TABLE IF NOT EXISTS identities (agent_id TEXT PRIMARY KEY, name TEXT, tags TEXT NOT NULL DEFAULT '[]', summary TEXT, inbound TEXT, updated_at INTEGER NOT NULL);
INSERT INTO messages VALUES ('m1', 't1', 'pi:a', 'pi@x', 'pi@y', 'hello', 'normal', NULL, 1, 1000);
INSERT INTO messages VALUES ('m2', 't1', 'pi:b', 'pi@y', 'pi@x', 'hi back', 'fyi', 'm1', 0, 2000);
INSERT INTO receipts VALUES ('m1', 'pi:b', 'pi@y', 'replied', 'extension', NULL, 1500);
INSERT INTO identities VALUES ('pi:a', 'pi@x', '["workstream:auth"]', 'fixing login', 'hold', 900);
`,
	dirs: string[] = [],
	tempDb = () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-store-"));
		dirs.push(dir);
		return join(dir, "pulsar.db");
	},
	message = (over: Partial<Message> = {}): Message => ({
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
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Store migrations, schema, queries & observatory", () => {
	test("a database without the sent_as column upgrades and keeps its messages", () => {
		const path = tempDb();
		const before = new Store(path);
		before.addMessage(message({ id: "old" }));
		before.db.exec(
			`ALTER TABLE messages DROP COLUMN sent_as; PRAGMA user_version = ${SCHEMA_VERSION - 1};`,
		);
		before.close();
		const store = new Store(path);
		const given = { body: "raw", priority: "normal" as const };
		store.addMessage(message({ id: "new", body: "changed" }), { given });
		store.addMessage(message({ id: "same", body: "raw" }), { given });
		const old = store.getMessage("old")!;
		const changed = store.getMessage("new")!;
		expect([
			store.version(),
			store.sentWith(old, { body: old.body }),
			store.sentWith(old, { body: "raw" }),
			store.sentWith(changed, given),
			store.sentWith(changed, { body: "raw" }),
			store.sentWith(changed, { ...given, priority: "urgent" }),
			store.sentWith(changed, { body: "changed" }),
			store.sentWith(store.getMessage("same")!, given),
		]).toEqual([SCHEMA_VERSION, true, false, true, true, false, false, true]);
		// The text can hold a secret that a plugin removed.
		expect(
			JSON.stringify(
				store.db.prepare("SELECT * FROM messages WHERE id='new'").get(),
			),
		).not.toContain("raw");
		store.close();
	});

	test("a released Codex submission does not make a confirmed message unread", () => {
		const store = new Store(":memory:");
		const identity = { threadId: "t", inputId: "i" };
		for (const seen of [false, true]) {
			const messageId = `release-${seen}`;
			store.setReceipt({
				messageId,
				agentId: "a",
				agentName: "a",
				state: "queued",
				via: null,
				detail: null,
				updatedAt: 1,
			});
			expect(store.reserveProviderDelivery(messageId, "a", identity)).toBe(
				true,
			);
			if (seen) store.confirmTranscriptDelivery("a", messageId, 1);
			store.reserveProviderDelivery(messageId, "a", null);
			expect(store.receipt(messageId, "a")?.state).toBe(
				seen ? "delivered" : "queued",
			);
		}
		store.close();
	});

	test("startup waits for the previous SQLite connection to release its lock", async () => {
		const path = tempDb();
		const previous = new DatabaseSync(path);
		previous.exec("CREATE TABLE probe(value); BEGIN EXCLUSIVE");
		const module = new URL("../src/store.ts", import.meta.url).href;
		const program = `import { Store } from ${JSON.stringify(module)};
			process.stdout.write("opening\\n");
			const store = new Store(process.argv[1]);
			store.close();`;
		const child = spawn(process.execPath, ["-e", program, path], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exit = once(child, "exit");
		let error = "";
		child.stderr.on("data", (data) => {
			error += data;
		});
		try {
			await Promise.race([once(child.stdout, "data"), exit]);
			await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			previous.close();
		}
		const [code] = await exit;
		expect({ code, error }).toEqual({ code: 0, error: "" });
	});

	test("loading SQLite preserves warnings; 1.x migration & v17 upgrades", () => {
		const run = spawnSync(
			process.execPath,
			[
				"-e",
				`const o=process.emitWarning;await import(${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)});if(process.emitWarning!==o)throw new Error("replaced");`,
			],
			{ encoding: "utf8" },
		);
		expect([run.stderr, run.status]).toEqual(["", 0]);

		const p1 = tempDb(),
			old = new DatabaseSync(p1);
		old.exec(SCHEMA_1X);
		old.close();
		const store = new Store(p1),
			id = store.machineId();
		expect([
			store.version(),
			store.getMessage("m1")?.expectReply,
			store.repliesTo("m1").map((m) => m.id),
			store.receiptsFor("m1")[0]?.state,
			store.loadIdentity("pi:a"),
			/^[0-9a-f-]{36}$/.test(id),
		]).toEqual([
			SCHEMA_VERSION,
			true,
			["m2"],
			"replied",
			{
				name: "pi@x",
				tags: ["workstream:auth"],
				activity: "fixing login",
				inbound: "hold",
			},
			true,
		]);
		store.close();
		const again = new Store(p1);
		expect(again.machineId()).toBe(id);
		again.close();

		const p2 = tempDb(),
			b2 = new Store(p2);
		b2.addMessage(message());
		b2.db.exec(`
			ALTER TABLE push_subscriptions DROP COLUMN command_approvals;
			INSERT INTO push_subscriptions (endpoint, p256dh, auth, login, created_at, previews) VALUES ('https://web.push.apple.com/old', 'key', 'secret', 'owner', 0, 0);
			ALTER TABLE receipts DROP COLUMN queued_action;
			INSERT INTO receipts (message_id, agent_id, agent_name, state, attempt, detail, updated_at, due_at) VALUES
			('m1','first','a','queued',1,'push failed, waits in the inbox: offline',1,1000),
			('m1','failed','b','queued',2,'push failed, waits in the inbox: offline',1,50);
			ALTER TABLE usage_hourly DROP COLUMN cache_write_unspecified;
			ALTER TABLE usage_hourly DROP COLUMN input_unspecified;
			INSERT INTO usage_hourly (hour,harness,model,project,session,cache_write_5m,cache_write_1h,records) VALUES (123,'claude','sonnet','','existing',5,7,1);
			PRAGMA user_version = 17;
		`);
		b2.close();
		const a2 = new Store(p2);
		expect([
			a2.version(),
			a2.db
				.prepare("SELECT previews, command_approvals FROM push_subscriptions")
				.get(),
			a2.queueFor("first")[0]?.queuedAction,
			a2.queueFor("failed")[0]?.queuedAction,
			a2.db
				.prepare(
					"SELECT cache_write_5m,cache_write_1h,cache_write_unspecified,input_unspecified FROM usage_hourly",
				)
				.get(),
		]).toEqual([
			SCHEMA_VERSION,
			{ previews: 0, command_approvals: 0 },
			"wait",
			"retry",
			{
				cache_write_5m: 5,
				cache_write_1h: 7,
				cache_write_unspecified: 0,
				input_unspecified: 0,
			},
		]);
		a2.close();
	});

	test("idempotency, native/provider recovery, 0600 modes & observatory", async () => {
		const mem = new Store(":memory:");
		expect([
			mem.addMessage(message()),
			mem.addMessage(message({ body: "second copy" })),
			mem.getMessage("m1")?.body,
		]).toEqual([true, false, "first"]);
		const receipt = {
			messageId: "m1",
			agentId: "peer/pi:a",
			agentName: "a",
			state: "queued" as const,
			via: "pool",
			detail: null,
			updatedAt: 10,
		};
		expect([
			mem.setReceipt({ ...receipt, attempt: 2 }),
			mem.setReceipt({
				...receipt,
				state: "nacked",
				attempt: 1,
				updatedAt: 20,
			}),
			mem.setReceipt({
				...receipt,
				state: "delivered",
				attempt: 2,
				updatedAt: 30,
			}),
		]).toEqual([true, false, true]);
		mem.close();

		const path = tempDb(),
			before = new Store(path),
			pr = {
				messageId: "m1",
				agentId: "codex:a",
				agentName: "a",
				state: "queued" as const,
				via: null,
				detail: null,
				updatedAt: Date.now(),
			},
			exact = { threadId: "thread-a", inputId: "input-a" };
		before.addMessage(message());
		for (const agentId of ["agy:a", "peer/agy:a"])
			before.setReceipt({
				messageId: "m1",
				agentId,
				agentName: agentId,
				state: "sent",
				via: "native-wake",
				detail: null,
				updatedAt: 1000,
			});
		before.setReceipt(pr);
		expect([
			before.reserveProviderDelivery("m1", pr.agentId, exact),
			before.reserveProviderDelivery("m1", pr.agentId, exact),
		]).toEqual([true, false]);
		before.close();

		const after = new Store(path);
		after.recoverNativeHookReceipts();
		expect([
			after.receipt("m1", "agy:a")?.state,
			after.receipt("m1", "peer/agy:a")?.state,
			after.dueProviderDeliveries(Date.now() + 20_000)[0]?.identity,
			after.confirmProviderDelivery(pr, { ...exact, inputId: "other" }, 1),
			after.confirmProviderDelivery(pr, exact, Date.now()),
			after.receipt("m1", pr.agentId)?.state,
		]).toEqual(["unknown", "sent", exact, false, true, "delivered"]);
		after.close();

		const mPath = tempDb(),
			mStore = new Store(mPath);
		mStore.audit({
			at: 1,
			principal: "t",
			op: "x",
			target: null,
			detail: null,
			ok: true,
		});
		if (process.platform !== "win32") {
			for (const s of ["", "-wal", "-shm"]) chmodSync(`${mPath}${s}`, 0o644);
			await mStore.secure();
			for (const s of ["", "-wal", "-shm"])
				expect(statSync(`${mPath}${s}`).mode & 0o777).toBe(0o600);
		}
		mStore.db.close();

		const obs = new Store(":memory:");
		try {
			obs.setAgentControlPolicy("auto-owned");
			obs.setLineage("pi:child", "pi:root", "spawn");
			obs.setLineage("pi:grandchild", "pi:child", "fork");
			obs.archiveAgent("pi:child", "operator");
			const prof = obs.upsertProfile({
				name: "Backend Fast",
				harness: "claude",
				model: "sonnet",
				effort: "medium",
				mode: "auto",
				worktree: true,
				copyEnv: true,
				tags: ["role:backend"],
				promptPrefix: "Run tests.",
				setupCmd: "bun install",
			});
			obs.setProjectPrefs({
				root: "/tmp/repo",
				defaultProfileId: null,
				copyEnv: false,
				setupCmd: "make setup",
			});
			expect([
				obs.getAgentControlPolicy(),
				obs.isDescendantAgent("pi:root", "pi:grandchild"),
				obs.isArchived("pi:child"),
				obs.unarchiveAgent("pi:child"),
				obs.getProfile("backend fast")?.id,
				obs.deleteProfile(prof.id),
				obs.getProjectPrefs("/tmp/repo")?.setupCmd,
			]).toEqual(["auto-owned", true, true, true, prof.id, true, "make setup"]);
		} finally {
			obs.close();
		}
	});

	test("a long thread returns its newest messages, oldest first", () => {
		const store = new Store(tempDb());
		try {
			for (let i = 1; i <= 5; i++)
				store.addMessage(
					message({ id: `m${i}`, createdAt: 1000 + Math.floor(i / 2) }),
				);
			expect(store.thread("t1", 3).map((m) => m.id)).toEqual([
				"m3",
				"m4",
				"m5",
			]);
			expect(store.thread("t1", 3, "pi:a").map((m) => m.id)).toEqual([
				"m3",
				"m4",
				"m5",
			]);
			expect(store.thread("t1").map((m) => m.id)).toHaveLength(5);
		} finally {
			store.close();
		}
	});
	test("message search treats a backslash in the query as a literal", () => {
		const mem = new Store(":memory:");
		const bodies = [
			"see C:\\temp\\x",
			"see C:tempx",
			"100% done",
			"ends with \\",
		];
		bodies.forEach((body, i) => {
			mem.addMessage(message({ id: `m${i}`, body, createdAt: i }));
		});
		const found = (query: string) => mem.search(null, query).map((m) => m.body);
		try {
			expect(found("C:\\temp")).toEqual([bodies[0]!]);
			expect(found("\\")).toEqual([bodies[3]!, bodies[0]!]);
			expect(found("0%")).toEqual([bodies[2]!]);
			expect(mem.search("pi:a", "with \\").map((m) => m.body)).toEqual([
				bodies[3]!,
			]);
		} finally {
			mem.close();
		}
	});
});
