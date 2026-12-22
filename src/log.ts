import { appendFile, open, rename, rm, stat } from "node:fs/promises";
import { ensureStateDir, logPath } from "./paths.ts";

const LOG_MAX_BYTES = 10 << 20;
const LOCK_STALE_MS = 10_000;

let queue: Promise<void> = Promise.resolve();

const tooBig = async (path: string, max: number) =>
	((await stat(path).catch(() => null))?.size ?? 0) >= max;

/**
 * Moves a full log to `<path>.1`. The daemon and the extensions in agent
 * processes write this file, and each opens it again for every line, so a
 * rename loses nothing. The lock stops a second process from moving the new,
 * short log over the old one.
 */
async function rotate(path: string, max: number) {
	if (!(await tooBig(path, max))) return;
	const lock = `${path}.lock`;
	const held = await open(lock, "wx").catch(() => null);
	if (!held) {
		const since = (await stat(lock).catch(() => null))?.mtimeMs;
		if (since !== undefined && Date.now() - since > LOCK_STALE_MS)
			await rm(lock, { force: true });
		return;
	}
	try {
		await held.close();
		if (await tooBig(path, max)) await rename(path, `${path}.1`);
	} finally {
		await rm(lock, { force: true });
	}
}

export async function appendLog(
	path: string,
	text: string,
	max = LOG_MAX_BYTES,
) {
	await rotate(path, max).catch(() => {});
	await appendFile(path, text);
}

export function daemonLog(line: string) {
	const text = `${new Date().toISOString()} ${line}\n`;
	queue = queue
		.then(() => ensureStateDir())
		.then(() => appendLog(logPath(), text))
		.catch(() => {});
}

export function flushLog(): Promise<void> {
	return queue;
}

export function debugLog(line: string) {
	if (process.env.PULSAR_DEBUG) daemonLog(line);
}
