import { lstat, mkdir, readdir } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { lazyCrypto } from "./lazy.ts";

export function inspectRoot() {
	return join(tmpdir(), `pulsar-inspect-${process.getuid?.() ?? "user"}`);
}

export function stateDir(): string {
	return (
		process.env.PULSAR_HOME ??
		join(
			process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
			"pulsar",
		)
	);
}

export async function ensureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function ensureStateDir(): Promise<string> {
	const dir = stateDir();
	await ensureDir(dir);
	return dir;
}

export function workflowsDir(): string {
	return join(stateDir(), "workflows");
}

export function secretsDir(): string {
	return join(stateDir(), "secrets");
}

export function pluginsDir(): string {
	return join(stateDir(), "plugins");
}

export function pluginsConfigPath(): string {
	return join(stateDir(), "plugins.json");
}

export function pluginDataDir(id: string): string {
	return join(stateDir(), "plugin-data", id);
}

export function pluginManifestCachePath(): string {
	return join(stateDir(), "plugins", "manifest-cache.json");
}

export const MAX_SOCKET_PATH = 103;

export function socketPath(): string {
	return socketPathFor(stateDir());
}

const PIPE_PREFIX = "\\\\.\\pipe\\";

export function isPipe(path: string): boolean {
	return path.startsWith(PIPE_PREFIX);
}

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

export async function checkedSocketPath(): Promise<string> {
	const path = socketPath();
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

export function installRoot(): string {
	return (
		process.env.PULSAR_INSTALL_ROOT ??
		join(
			process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
			"pulsar",
		)
	);
}

export const KEEP_BUILDS = 10;
export const KEEP_BUILD_MS = 2 * 24 * 60 * 60_000;
export const MAX_BUILDS = 30;

export async function buildRetention(root: string, now = Date.now()) {
	const keep: string[] = [];
	const prune: string[] = [];
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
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

export async function retainedBuilds(root = installRoot(), now = Date.now()) {
	return (await buildRetention(root, now)).keep;
}

export function currentCli(): string {
	return join(installRoot(), "current", "dist", "cli.js");
}
