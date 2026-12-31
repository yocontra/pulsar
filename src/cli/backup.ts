import { createHash } from "node:crypto";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { DaemonLock } from "../daemon-lock.ts";
import { socketPathFor, stateDir } from "../paths.ts";
import { loadSqlite } from "../sqlite.ts";
import { style } from "../style.ts";
import { VERSION } from "../version.ts";
import { BOOL, cliParse, fail } from "./shared.ts";

export interface BackupFileEntry {
	path: string;
	size: number;
	sha256: string;
}

export interface BackupManifest {
	version: 1;
	pulsarVersion: string;
	createdAt: string;
	timestamp: number;
	schemaVersion: number;
	files: BackupFileEntry[];
}

export interface RestoreResult {
	manifest: BackupManifest;
	restored: string[];
	warnings: string[];
}

const MANIFEST_NAME = "manifest.json";
const BACKUP_CONFIG_FILES = ["plugins.json", "settings.json"] as const;
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;

export function isExcludedBackupName(relPath: string): boolean {
	const parts = relPath.split(/[\\/]+/).filter(Boolean);
	for (const part of parts) {
		const lower = part.toLowerCase();
		if (
			lower.startsWith(".secrets") ||
			lower === "secrets" ||
			lower === "vapid.json" ||
			lower === "identity-cache.json" ||
			lower.startsWith(".sensitive") ||
			lower.includes(".sensitive.") ||
			lower.endsWith(".sensitive") ||
			lower.startsWith("sensitive-") ||
			lower === "sensitive-policy.json" ||
			lower.endsWith(".sock") ||
			lower.endsWith(".lock") ||
			lower.endsWith(".pid") ||
			lower.endsWith(".defer") ||
			lower.endsWith(".tmp") ||
			lower.includes(".tmp.") ||
			lower.startsWith(".tmp") ||
			lower.endsWith(".key") ||
			lower.endsWith(".pem") ||
			lower.endsWith("-wal") ||
			lower.endsWith("-shm") ||
			lower.endsWith("-journal")
		) {
			return true;
		}
	}
	return false;
}

function isSafeRelativePath(rel: string): boolean {
	if (!rel || typeof rel !== "string") return false;
	if (isAbsolute(rel) || rel.includes("\\") || rel.includes("\0")) return false;
	const parts = rel.split("/");
	return parts.every((p) => p.length > 0 && p !== "." && p !== "..");
}

async function assertNoSymlinkComponents(
	baseDir: string,
	relPath?: string,
	label = "path",
): Promise<void> {
	try {
		const baseSt = await lstat(baseDir);
		if (baseSt.isSymbolicLink()) {
			throw new Error(`refusing symlink ${label} directory: ${baseDir}`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
	if (!relPath) return;
	const parts = relPath.split("/").filter(Boolean);
	let cur = baseDir;
	for (const part of parts) {
		cur = join(cur, part);
		try {
			const st = await lstat(cur);
			if (st.isSymbolicLink()) {
				throw new Error(`refusing symlink in ${label}: ${relPath}`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			throw err;
		}
	}
}

async function fileSha256AndSize(
	path: string,
): Promise<{ size: number; sha256: string }> {
	const buf = await readFile(path);
	return {
		size: buf.byteLength,
		sha256: createHash("sha256").update(buf).digest("hex"),
	};
}

function sqliteEscapePath(path: string): string {
	return path.replace(/'/g, "''");
}

async function copyDirFiltered(
	srcDir: string,
	destDir: string,
	baseRel: string,
	out: BackupFileEntry[],
): Promise<void> {
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(srcDir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
		throw err;
	}
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
		if (isExcludedBackupName(rel)) continue;
		const srcPath = join(srcDir, entry.name);
		const destPath = join(destDir, entry.name);
		if (entry.isDirectory()) {
			await copyDirFiltered(srcPath, destPath, rel, out);
		} else if (entry.isFile()) {
			await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
			await copyFile(srcPath, destPath);
			await chmod(destPath, 0o600);
			const meta = await fileSha256AndSize(destPath);
			out.push({ path: rel, ...meta });
		}
	}
}

export async function backupState(
	targetDir: string,
	opts: { stateDir?: string } = {},
): Promise<BackupManifest> {
	if (!targetDir?.trim()) throw new Error("usage: pulsar backup <target-dir>");
	const srcState = resolve(opts.stateDir ?? stateDir());
	const destDir = resolve(targetDir);
	const relTarget = relative(srcState, destDir);
	if (
		relTarget === "" ||
		(!relTarget.startsWith("..") && !isAbsolute(relTarget))
	) {
		throw new Error(
			"backup target directory must not be inside the Pulsar state directory",
		);
	}

	await mkdir(destDir, { recursive: true, mode: 0o700 });
	const now = Date.now();
	// Build the full copy beside the earlier backup, so a failure keeps it.
	const stage = join(destDir, `.backup-${process.pid}-${now}.tmp`);
	try {
		await mkdir(stage, { mode: 0o700 });
		const manifest = await stageBackup(srcState, stage, now);
		for (const { path } of manifest.files) {
			await mkdir(dirname(join(destDir, path)), {
				recursive: true,
				mode: 0o700,
			});
			await rename(join(stage, path), join(destDir, path));
		}
		await rename(join(stage, MANIFEST_NAME), join(destDir, MANIFEST_NAME));
		return manifest;
	} finally {
		await rm(stage, { recursive: true, force: true }).catch(() => {});
	}
}

async function stageBackup(
	srcState: string,
	destDir: string,
	now: number,
): Promise<BackupManifest> {
	const files: BackupFileEntry[] = [];
	let schemaVersion = 0;

	// Online SQLite backup via VACUUM INTO.
	const srcDbPath = join(srcState, "pulsar.db");
	let hasDb = false;
	try {
		const st = await lstat(srcDbPath);
		hasDb = st.isFile();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (hasDb) {
		const destDbPath = join(destDir, "pulsar.db");
		const { DatabaseSync } = loadSqlite();
		const db = new DatabaseSync(srcDbPath);
		try {
			db.exec("PRAGMA busy_timeout = 5000;");
			const row = db.prepare("PRAGMA user_version").get() as
				| { user_version?: number }
				| undefined;
			schemaVersion = Number(row?.user_version ?? 0);
			db.exec(`VACUUM INTO '${sqliteEscapePath(destDbPath)}'`);
		} finally {
			db.close();
		}
		await chmod(destDbPath, 0o600);
		const meta = await fileSha256AndSize(destDbPath);
		files.push({ path: "pulsar.db", ...meta });
	}

	// Copy allowed top-level config files.
	for (const name of BACKUP_CONFIG_FILES) {
		const srcPath = join(srcState, name);
		try {
			const st = await lstat(srcPath);
			if (!st.isFile()) continue;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw err;
		}
		const destPath = join(destDir, name);
		await copyFile(srcPath, destPath);
		await chmod(destPath, 0o600);
		const meta = await fileSha256AndSize(destPath);
		files.push({ path: name, ...meta });
	}

	// Copy workflows/ directory (filtered).
	await copyDirFiltered(
		join(srcState, "workflows"),
		join(destDir, "workflows"),
		"workflows",
		files,
	);

	const manifest: BackupManifest = {
		version: 1,
		pulsarVersion: VERSION,
		createdAt: new Date(now).toISOString(),
		timestamp: now,
		schemaVersion,
		files,
	};
	await writeFile(
		join(destDir, MANIFEST_NAME),
		`${JSON.stringify(manifest, null, "\t")}\n`,
		{ mode: 0o600 },
	);
	return manifest;
}

function parseManifest(raw: string): BackupManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("backup manifest.json is not valid JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("backup manifest.json must be an object");
	}
	const m = parsed as Partial<BackupManifest>;
	if (m.version !== 1) {
		throw new Error(
			`unsupported backup manifest version: ${String(m.version)}`,
		);
	}
	if (
		typeof m.schemaVersion !== "number" ||
		!Number.isInteger(m.schemaVersion)
	) {
		throw new Error("backup manifest.json is missing integer schemaVersion");
	}
	if (!Array.isArray(m.files)) {
		throw new Error("backup manifest.json is missing files array");
	}
	for (const entry of m.files) {
		if (!entry || typeof entry !== "object") {
			throw new Error("backup manifest.json contains an invalid file entry");
		}
		if (!isSafeRelativePath(entry.path)) {
			throw new Error(
				`backup manifest.json contains unsafe path "${String(entry.path)}"`,
			);
		}
		if (isExcludedBackupName(entry.path)) {
			throw new Error(
				`backup manifest.json contains excluded file "${entry.path}"`,
			);
		}
		if (typeof entry.size !== "number" || entry.size < 0) {
			throw new Error(
				`backup manifest.json contains invalid size for "${entry.path}"`,
			);
		}
		if (
			typeof entry.sha256 !== "string" ||
			!/^[0-9a-f]{64}$/i.test(entry.sha256)
		) {
			throw new Error(
				`backup manifest.json contains invalid sha256 for "${entry.path}"`,
			);
		}
		entry.sha256 = entry.sha256.toLowerCase();
	}
	return m as BackupManifest;
}

async function detectDaemonRunning(dir: string): Promise<boolean> {
	try {
		const sock = socketPathFor(dir);
		const lock = new DaemonLock(sock);
		const holder = await lock.holder();
		return holder !== null;
	} catch {
		return false;
	}
}

export async function restoreState(
	backupDir: string,
	opts: {
		stateDir?: string;
		force?: boolean;
		isDaemonRunning?: () => Promise<boolean>;
	} = {},
): Promise<RestoreResult> {
	if (!backupDir?.trim())
		throw new Error("usage: pulsar restore <backup-dir> [--force]");
	const srcDir = resolve(backupDir);
	const destState = resolve(opts.stateDir ?? stateDir());
	const force = opts.force === true;
	const warnings: string[] = [];

	let manifestText: string;
	try {
		manifestText = await readFile(join(srcDir, MANIFEST_NAME), "utf8");
	} catch {
		throw new Error(`missing or unreadable ${MANIFEST_NAME} in ${srcDir}`);
	}
	const manifest = parseManifest(manifestText);
	await assertNoSymlinkComponents(srcDir, undefined, "backup");
	await assertNoSymlinkComponents(destState, undefined, "state");

	// Validate every declared file exists and matches checksum before touching stateDir.
	for (const entry of manifest.files) {
		await assertNoSymlinkComponents(srcDir, entry.path, "backup");
		await assertNoSymlinkComponents(destState, entry.path, "state");
		const srcFile = join(srcDir, entry.path);
		let st: import("node:fs").Stats;
		try {
			st = await lstat(srcFile);
		} catch {
			throw new Error(`backup file missing: ${entry.path}`);
		}
		if (!st.isFile() || st.isSymbolicLink()) {
			throw new Error(`backup entry is not a regular file: ${entry.path}`);
		}
		const actual = await fileSha256AndSize(srcFile);
		if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
			throw new Error(`backup checksum mismatch for ${entry.path}`);
		}
	}

	const daemonRunning = opts.isDaemonRunning
		? await opts.isDaemonRunning()
		: await detectDaemonRunning(destState);
	const targetDb = join(destState, "pulsar.db");
	const restoresDb = manifest.files.some((f) => f.path === "pulsar.db");
	const existingTargets: string[] = [];
	for (const entry of manifest.files) {
		const destFile = join(destState, entry.path);
		const exists = await lstat(destFile).then(
			() => true,
			() => false,
		);
		if (exists) existingTargets.push(entry.path);
	}

	if (existingTargets.length > 0 || daemonRunning) {
		if (!force) {
			const why = daemonRunning
				? "a Pulsar daemon appears to be running"
				: `existing files would be overwritten (${existingTargets.slice(0, 3).join(", ")}${existingTargets.length > 3 ? ", ..." : ""})`;
			throw new Error(
				`refusing to restore because ${why}; stop the daemon and pass --force to overwrite`,
			);
		}
		if (daemonRunning) {
			warnings.push(
				"Pulsar daemon appears to be running; restart it after restore so it opens the restored database",
			);
		}
	}

	await mkdir(destState, { recursive: true, mode: 0o700 });
	const stageDir = join(
		destState,
		`.restore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	await mkdir(stageDir, { recursive: true, mode: 0o700 });
	const restored: string[] = [];

	try {
		// Phase 1: copy all validated files into staging directory.
		for (const entry of manifest.files) {
			const srcFile = join(srcDir, entry.path);
			const stagedFile = join(stageDir, entry.path);
			await mkdir(dirname(stagedFile), { recursive: true, mode: 0o700 });
			await copyFile(srcFile, stagedFile);
			await chmod(stagedFile, 0o600);
		}

		// Phase 2: remove stale SQLite sidecars if restoring pulsar.db.
		if (restoresDb) {
			for (const suffix of SQLITE_SIDECARS) {
				await rm(`${targetDb}${suffix}`, { force: true }).catch(() => {});
			}
		}

		// Phase 3: atomically rename each staged file into place.
		for (const entry of manifest.files) {
			const stagedFile = join(stageDir, entry.path);
			const destFile = join(destState, entry.path);
			await mkdir(dirname(destFile), { recursive: true, mode: 0o700 });
			await rename(stagedFile, destFile);
			restored.push(entry.path);
		}
	} finally {
		await rm(stageDir, { recursive: true, force: true }).catch(() => {});
	}

	return { manifest, restored, warnings };
}

export async function runBackupCommand(rest: string[]): Promise<void> {
	const { values, positionals } = cliParse(rest, { json: BOOL });
	const [targetDir] = positionals;
	if (!targetDir || positionals.length !== 1) {
		fail("usage: pulsar backup <target-dir> [--json]");
	}
	const manifest = await backupState(targetDir);
	if (values.json) {
		console.log(JSON.stringify(manifest, null, 2));
		return;
	}
	console.log(
		`${style.ok("Backup written to")} ${style.bold(resolve(targetDir))} ${style.dim(`(${manifest.files.length} file${manifest.files.length === 1 ? "" : "s"}, schema v${manifest.schemaVersion})`)}`,
	);
}

export async function runRestoreCommand(rest: string[]): Promise<void> {
	const { values, positionals } = cliParse(rest, {
		force: BOOL,
		json: BOOL,
	});
	const [backupDir] = positionals;
	if (!backupDir || positionals.length !== 1) {
		fail("usage: pulsar restore <backup-dir> [--force] [--json]");
	}
	const result = await restoreState(backupDir, {
		force: values.force === true,
	});
	if (values.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	for (const w of result.warnings) {
		console.error(style.warn(`Warning: ${w}`));
	}
	console.log(
		`${style.ok("Restored")} ${result.restored.length} file${result.restored.length === 1 ? "" : "s"} from ${style.bold(basename(resolve(backupDir)))} ${style.dim(`(schema v${result.manifest.schemaVersion})`)}`,
	);
}
