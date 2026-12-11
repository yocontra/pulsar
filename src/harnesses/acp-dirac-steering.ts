import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function diracWhisperText(text: string) {
	return !/(^|\s)\/[a-zA-Z0-9_.:@-]+(?=\s|$)/.test(text);
}

async function readJournal(path: string, limit: number, tail = false) {
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("Invalid Dirac journal");
		const size = stat.size;
		if (!tail && size > limit) return "";
		const start = Math.max(0, size - limit);
		const buf = Buffer.alloc(size - start);
		const { bytesRead } = await handle.read(buf, 0, buf.length, start);
		return buf.toString("utf8", 0, bytesRead);
	} finally {
		await handle.close();
	}
}

export async function diracTaskJournal(
	session: string,
	cwd: string,
	env: Readonly<Record<string, string | undefined>>,
) {
	if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(session)) return null;
	const data = resolve(
		cwd,
		env.DIRAC_DATA_DIR ||
			join(env.DIRAC_DIR || join(env.HOME || homedir(), ".dirac"), "data"),
	);
	try {
		const map = JSON.parse(
			await readJournal(
				join(data, "acp-session-runtime-configs", `${session}.json`),
				64 * 1024,
			),
		);
		if (
			typeof map?.taskId !== "string" ||
			!/^\d{1,24}$/.test(map.taskId) ||
			typeof map.cwd !== "string" ||
			(map.cwd !== cwd && (await realpath(map.cwd)) !== (await realpath(cwd)))
		)
			return null;
		return join(data, "tasks", map.taskId, "ui_messages.jsonl");
	} catch {
		return null;
	}
}

export async function diracWhisperReceipt(
	journal: string,
	text: string,
	ids: ReadonlySet<string>,
) {
	if (!ids.size) return false;
	try {
		const tail = await readJournal(journal, 2 * 1024 * 1024, true);
		let match: string | undefined;
		for (const line of tail.split("\n")) {
			if (!line.includes('"steering"')) continue;
			try {
				const row = JSON.parse(line);
				const message = row?.message;
				if (
					row?.type === "create" &&
					ids.has(message?.id) &&
					message.content?.type === "markdown" &&
					message.content.role === "user" &&
					message.content.content === text &&
					message.content.steering?.status === "queued"
				) {
					if (match) return false;
					match = message.id;
				}
			} catch {}
		}
		return match ?? false;
	} catch {
		return false;
	}
}
