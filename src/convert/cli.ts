import { driverFor } from "../harnesses/index.ts";
import { canConvert } from "./harnesses.ts";
import { convertSession } from "./index.ts";
import { nativeSessionFile } from "./locate.ts";

const ADDRESS = /^(?:agent:)?([a-z]+):(?:pid:(\d+)|([0-9a-f-]{36}))$/i;

/**
 * The command that continues the conversation of the agent `address` in `to`,
 * or null when that session is not on this machine or a harness has no
 * converter.
 */
export async function convertForCli(
	address: string,
	sourceCwd: string | null,
	to: string,
	cwd: string,
	note?: string,
): Promise<string[] | null> {
	const [, from, pid, sessionId] = ADDRESS.exec(address) ?? [];
	if (!from || !canConvert(from) || !canConvert(to)) return null;
	const file = await nativeSessionFile({
		harness: from,
		sessionId: sessionId ?? null,
		pid: pid ? Number(pid) : null,
		cwd: sourceCwd,
	});
	if (!file) return null;
	const made = await convertSession({ from, to, file, cwd });
	const args = driverFor(to)?.nativeResume?.args(made.sessionId, {
		cwd,
		lastSeen: Date.now(),
		sessionFile: made.file,
	});
	if (!args) return null;
	return note?.trim() ? [...args, note.trim()] : args;
}
