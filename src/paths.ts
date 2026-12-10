import { lstat, mkdir, readdir } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { lazyCrypto } from "./lazy.ts";

/**
 * Root for all Pulsar state. Override with PULSAR_HOME (used by tests). Only
 * the path: `ensureStateDir` creates it.
 */
export function stateDir(): string {
	return (
		process.env.PULSAR_HOME ??
		join(
			process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
			"pulsar",
		)
	);
}

/** Recreate private state directories if they have been removed since the last use. */
export async function ensureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** The state folder, created when missing. */
export async function ensureStateDir(): Promise<string> {
	const dir = stateDir();
	await ensureDir(dir);
	return dir;
}

/** Durable TypeScript/JavaScript workflow scripts directory (`<stateDir()>/workflows`). */
export function workflowsDir(): string {
	return join(stateDir(), "workflows");
}

/** Ephemeral 0600 secret files directory (`<stateDir()>/secrets`). */
export function secretsDir(): string {
	return join(stateDir(), "secrets");
}

/**
 * Longest unix socket path that binds everywhere: macOS's `sun_path` holds
 * 104 bytes with the NUL (Linux 108).
 */
export const MAX_SOCKET_PATH = 103;

/**
 * The daemon's socket: `<state>/bus.sock`, or, when that path is too long
 * to bind (a deep PULSAR_HOME), a short one derived from the state folder:
 * `<tmp>/pulsar-<uid>/<hash>.sock` in a 0700 folder this user owns. The
 * daemon and its clients compute the same path, so nothing is recorded.
 */
export function socketPath(): string {
	return socketPathFor(stateDir());
}

/** Windows' namespace for local IPC: Node can't listen on a file path there. */
const PIPE_PREFIX = "\\\\.\\pipe\\";

/** A Windows named pipe path (`\\.\pipe\...`), which has no folder or file. */
export function isPipe(path: string): boolean {
	return path.startsWith(PIPE_PREFIX);
}

/**
 * Where files kept beside the socket go (its lock, the service claim,
 * stamps): next to a Unix socket. A named pipe has no folder: they go in
 * a per-user temp folder, named after the pipe, so every process that
 * knows the pipe finds them (the pipe's name already hashes the state folder).
 */
let pipeUser: string | null = null;

function osUser(): string {
	try {
		return userInfo().username.toLowerCase();
	} catch {
		return "";
	}
}

export function socketFileBase(sock: string): string {
	if (!isPipe(sock)) return sock;
	pipeUser ??= lazyCrypto()
		.createHash("sha256")
		.update(osUser())
		.digest("hex")
		.slice(0, 8);
	return join(
		tmpdir(),
		`pulsar-pipes-${pipeUser}`,
		sock.slice(PIPE_PREFIX.length),
	);
}

/**
 * The socket for a state folder. On Windows a named pipe named after the
 * folder (pipes share one machine-wide namespace), so each PULSAR_HOME has
 * its own daemon there too.
 */
export function socketPathFor(
	state: string,
	platform: NodeJS.Platform = process.platform,
): string {
	if (platform === "win32") {
		const hash = lazyCrypto()
			.createHash("sha256")
			.update(state.toLowerCase())
			.digest("hex")
			.slice(0, 16);
		return `${PIPE_PREFIX}pulsar-${hash}`;
	}
	const path = join(state, "bus.sock");
	if (Buffer.byteLength(path) <= MAX_SOCKET_PATH) return path;
	return shortSocketPath(state);
}

/** The short socket path for a state folder (only the name; see `checkedSocketPath`). */
function shortSocketPath(state: string): string {
	const uid = process.getuid?.() ?? 0;
	const hash = lazyCrypto()
		.createHash("sha256")
		.update(state)
		.digest("hex")
		.slice(0, 16);
	for (const base of [tmpdir(), "/tmp"]) {
		const path = join(base, `pulsar-${uid}`, `${hash}.sock`);
		if (Buffer.byteLength(path) <= MAX_SOCKET_PATH) return path;
	}
	throw new Error(`no socket path short enough for ${state}`);
}

/**
 * `socketPath`, with its folder made and checked: the state folder, or for a
 * short path a 0700 folder this user owns. Another user's folder (or a
 * symlink) in a shared /tmp is refused, by the daemon and its clients alike.
 */
export async function checkedSocketPath(): Promise<string> {
	const path = socketPath();
	// A named pipe has no folder; the files beside it go in the state folder.
	if (isPipe(path)) {
		await ensureStateDir();
		const dir = dirname(socketFileBase(path));
		await ensureDir(dir);
		const st = await lstat(dir);
		if (!st.isDirectory())
			throw new Error(`refusing pipe folder ${dir}: not a directory`);
		return path;
	}
	const dir = dirname(path);
	await ensureDir(dir);
	if (dir === stateDir()) return path;
	const uid = process.getuid?.() ?? 0;
	const st = await lstat(dir);
	if (
		!st.isDirectory() ||
		(process.getuid && st.uid !== uid) ||
		(st.mode & 0o077) !== 0
	)
		throw new Error(`refusing socket folder ${dir}: not private to this user`);
	return path;
}

export function dbPath(): string {
	return join(stateDir(), "pulsar.db");
}

export function logPath(): string {
	return join(stateDir(), "daemon.log");
}

/** Where `pulsar setup` installs versions; agents run `<root>/current`. */
export function installRoot(): string {
	return (
		process.env.PULSAR_INSTALL_ROOT ??
		join(
			process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
			"pulsar",
		)
	);
}

/** An upgrade keeps at least this many of the newest installed builds... */
export const KEEP_BUILDS = 10;
/** ...and any installed in the last two days... */
export const KEEP_BUILD_MS = 2 * 24 * 60 * 60_000;
/** ...up to this many in all. */
export const MAX_BUILDS = 30;

/** Classify one snapshot so app asset lookup and setup prune the same builds. */
export async function buildRetention(root: string, now = Date.now()) {
	const keep: string[] = [];
	const prune: string[] = [];
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	// Setup has used plain versions, prereleases and version-build suffixes.
	const candidates = entries.filter(
		(entry) =>
			entry.isDirectory() &&
			/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(entry.name),
	);
	const found = await Promise.all(
		candidates.map(async ({ name }) => {
			const dir = join(root, name);
			try {
				const [build, dist, cli] = await Promise.all([
					lstat(dir),
					lstat(join(dir, "dist")),
					lstat(join(dir, "dist", "cli.js")),
				]);
				return build.isDirectory() && dist.isDirectory() && cli.isFile()
					? { name, at: build.mtimeMs }
					: null;
			} catch {
				return null;
			}
		}),
	);
	const builds = found.filter((build) => build !== null);
	builds.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
	for (const [i, build] of builds.entries()) {
		if (i < MAX_BUILDS && (i < KEEP_BUILDS || now - build.at < KEEP_BUILD_MS))
			keep.push(build.name);
		else prune.push(build.name);
	}
	return { keep, prune };
}

/** Builds whose hashed app files remain available to pages opened before an upgrade. */
export async function retainedBuilds(root = installRoot(), now = Date.now()) {
	return (await buildRetention(root, now)).keep;
}

/** The installed `current` CLI, when setup has run on this machine. */
export function currentCli(): string {
	return join(installRoot(), "current", "dist", "cli.js");
}
