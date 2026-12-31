import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	backupState,
	isExcludedBackupName,
	restoreState,
} from "../src/cli/backup.ts";
import { socketFileBase, socketPathFor } from "../src/paths.ts";
import {
	spawnDetachedRestart,
	validateRestartTarget,
} from "../src/run-daemon.ts";
import { loadSqlite } from "../src/sqlite.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTmp(prefix: string): string {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
}

describe("backup and restore", () => {
	test("excludes sockets, locks, temps, secrets, and sensitive markers", () => {
		expect(isExcludedBackupName("bus.sock")).toBe(true);
		expect(isExcludedBackupName("daemon.lock")).toBe(true);
		expect(isExcludedBackupName("daemon.pid")).toBe(true);
		expect(isExcludedBackupName("foo.tmp")).toBe(true);
		expect(isExcludedBackupName(".secrets.json")).toBe(true);
		expect(isExcludedBackupName("secrets/token")).toBe(true);
		expect(isExcludedBackupName("vapid.json")).toBe(true);
		expect(isExcludedBackupName("identity-cache.json")).toBe(true);
		expect(isExcludedBackupName("sensitive-policy.json")).toBe(true);
		expect(isExcludedBackupName("pulsar.db-wal")).toBe(true);
		expect(isExcludedBackupName("pulsar.db")).toBe(false);
		expect(isExcludedBackupName("plugins.json")).toBe(false);
		expect(isExcludedBackupName("workflows/ci.json")).toBe(false);
	});

	test("online SQLite backup, manifest validation, and atomic restore with --force guard", async () => {
		const state = makeTmp("pulsar-state-");
		const backupDir = makeTmp("pulsar-backup-");
		const targetState = makeTmp("pulsar-restore-");

		// Seed SQLite DB.
		const { DatabaseSync } = loadSqlite();
		const db = new DatabaseSync(join(state, "pulsar.db"));
		db.exec(
			"PRAGMA journal_mode = WAL; PRAGMA user_version = 7; CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT); INSERT INTO items VALUES ('k1', 'hello');",
		);
		db.close();

		// Seed allowed configs + workflows.
		writeFileSync(join(state, "plugins.json"), '{"version":1,"plugins":{}}\n');
		writeFileSync(join(state, "settings.json"), '{"remote":false}\n');
		mkdirSync(join(state, "workflows"), { recursive: true });
		writeFileSync(
			join(state, "workflows", "deploy.json"),
			'{"id":"deploy","steps":[]}\n',
		);

		// Seed excluded files that must NEVER enter the backup.
		writeFileSync(join(state, "bus.sock"), "fake-sock");
		writeFileSync(join(state, "bus.sock.lock"), "123");
		writeFileSync(join(state, ".secrets.enc"), "secret");
		writeFileSync(join(state, "vapid.json"), "vapid");
		writeFileSync(join(state, "sensitive-policy.json"), "policy");
		writeFileSync(join(state, "workflows", ".secrets.tmp"), "bad");

		// Refuse backup dir inside state dir.
		await expect(
			backupState(join(state, "nested-backup"), { stateDir: state }),
		).rejects.toThrow(/inside/);

		const manifest = await backupState(backupDir, { stateDir: state });
		expect(manifest.version).toBe(1);
		expect(manifest.schemaVersion).toBe(7);
		expect(manifest.files.map((f) => f.path).sort()).toEqual([
			"plugins.json",
			"pulsar.db",
			"settings.json",
			"workflows/deploy.json",
		]);
		expect(existsSync(join(backupDir, "manifest.json"))).toBe(true);
		expect(existsSync(join(backupDir, ".secrets.enc"))).toBe(false);
		expect(existsSync(join(backupDir, "bus.sock"))).toBe(false);
		expect(existsSync(join(backupDir, "vapid.json"))).toBe(false);
		expect(existsSync(join(backupDir, "sensitive-policy.json"))).toBe(false);
		expect(existsSync(join(backupDir, "workflows", ".secrets.tmp"))).toBe(
			false,
		);

		// Restore into empty state dir succeeds.
		const res = await restoreState(backupDir, {
			stateDir: targetState,
			isDaemonRunning: async () => false,
		});
		expect(res.restored.sort()).toEqual([
			"plugins.json",
			"pulsar.db",
			"settings.json",
			"workflows/deploy.json",
		]);
		expect(
			readFileSync(join(targetState, "workflows", "deploy.json"), "utf8"),
		).toContain("deploy");

		const restoredDb = new DatabaseSync(join(targetState, "pulsar.db"), {
			readOnly: true,
		});
		const row = restoredDb
			.prepare("SELECT val FROM items WHERE id = 'k1'")
			.get() as { val: string };
		restoredDb.close();
		expect(row.val).toBe("hello");

		// Refuses to overwrite existing DB without --force.
		await expect(
			restoreState(backupDir, {
				stateDir: targetState,
				isDaemonRunning: async () => false,
			}),
		).rejects.toThrow(/--force/);

		// Succeeds with --force and warns if daemon appears running.
		const forced = await restoreState(backupDir, {
			stateDir: targetState,
			force: true,
			isDaemonRunning: async () => true,
		});
		expect(forced.warnings.length).toBeGreaterThan(0);

		// Rejects tampered checksum.
		writeFileSync(join(backupDir, "settings.json"), '{"tampered":true}\n');
		await expect(
			restoreState(backupDir, {
				stateDir: targetState,
				force: true,
				isDaemonRunning: async () => false,
			}),
		).rejects.toThrow(/checksum/);
	});

	test("safe restart guard validates target syntax/exports and spawns detached handover", async () => {
		const dir = makeTmp("pulsar-restart-");
		const good = join(dir, "good.js");
		const bad = join(dir, "bad.js");
		const marker = join(dir, "restarted.txt");
		writeFileSync(good, "export const ready = true;\n");
		writeFileSync(bad, "export const broken = (\n");

		expect((await validateRestartTarget(good)).ok).toBe(true);
		expect(
			(
				await validateRestartTarget(good, {
					expectedExports: ["ready"],
				})
			).ok,
		).toBe(true);
		const missingExport = await validateRestartTarget(good, {
			expectedExports: ["nope"],
		});
		expect(missingExport.ok).toBe(false);
		const badSyntax = await validateRestartTarget(bad);
		expect(badSyntax.ok).toBe(false);
		const missingFile = await validateRestartTarget(join(dir, "missing.js"));
		expect(missingFile.ok).toBe(false);

		const writer = join(dir, "writer.js");
		writeFileSync(
			writer,
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ok");\n`,
		);
		const spawned = spawnDetachedRestart({
			entry: writer,
			args: [],
			delayMs: 25,
		});
		expect(typeof spawned.pid).toBe("number");
		const deadline = Date.now() + 3000;
		while (!existsSync(marker) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(readFileSync(marker, "utf8")).toBe("ok");
	});
});

test("a failed backup keeps the earlier backup in the same folder", async () => {
	const state = makeTmp("pulsar-state-");
	const target = makeTmp("pulsar-backup-");
	const { DatabaseSync } = loadSqlite();
	const db = new DatabaseSync(join(state, "pulsar.db"));
	db.exec("CREATE TABLE items (id TEXT); INSERT INTO items VALUES ('k1');");
	db.close();
	writeFileSync(join(state, "settings.json"), '{"remote":false}\n');
	await backupState(target, { stateDir: state });
	const before = readdirSync(target).sort();

	writeFileSync(join(state, "settings.json"), '{"remote":true}\n');
	writeFileSync(join(state, "pulsar.db"), "not a database ".repeat(100));
	await expect(backupState(target, { stateDir: state })).rejects.toThrow();
	expect(readdirSync(target).sort()).toEqual(before);
	const restored = makeTmp("pulsar-restore-");
	await restoreState(target, { stateDir: restored });
	expect(readFileSync(join(restored, "settings.json"), "utf8")).toContain(
		"false",
	);
});

test("a lock file of a dead daemon does not block a restore", async () => {
	const state = makeTmp("pulsar-state-");
	const target = makeTmp("pulsar-backup-");
	writeFileSync(join(state, "settings.json"), "{}\n");
	await backupState(target, { stateDir: state });
	const restored = makeTmp("pulsar-restore-");
	const dead = spawnSync(process.execPath, ["-e", ""]).pid;
	writeFileSync(
		`${socketFileBase(socketPathFor(restored))}.lock`,
		String(dead),
	);
	expect((await restoreState(target, { stateDir: restored })).warnings).toEqual(
		[],
	);
});
