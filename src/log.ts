import { appendFile } from "node:fs/promises";
import { ensureStateDir, logPath } from "./paths.ts";

let queue: Promise<void> = Promise.resolve();

export function daemonLog(line: string) {
	const text = `${new Date().toISOString()} ${line}\n`;
	queue = queue
		.then(() => ensureStateDir())
		.then(() => appendFile(logPath(), text))
		.catch(() => {});
}

export function flushLog(): Promise<void> {
	return queue;
}

export function debugLog(line: string) {
	if (process.env.PULSAR_DEBUG) daemonLog(line);
}
