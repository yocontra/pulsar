import { lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { headAsync } from "../util.ts";
import type { PiJournalIndex } from "./pi-child-journal.ts";
import { piAgentDir } from "./pi-paths.ts";
import { hostSessionId, piSessionFileById } from "./pi-sessions.ts";
import type { FoundSubagent, SessionRef } from "./types.ts";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function header(
	file: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		const line = (await headAsync(file, 8192)).split("\n", 1)[0]!;
		const row = JSON.parse(line);
		return row?.type === "session" ? row : undefined;
	} catch {
		return;
	}
}

export async function verifyPiChildTranscript(
	parent: SessionRef,
	id: unknown,
	file: unknown,
	expectedParentFile?: string,
): Promise<string | undefined> {
	const parentId = hostSessionId(parent);
	if (
		!parentId ||
		!SESSION_ID.test(parentId) ||
		typeof id !== "string" ||
		!SESSION_ID.test(id) ||
		id === parentId ||
		typeof file !== "string" ||
		file.length > 4096 ||
		!isAbsolute(file) ||
		!basename(file).endsWith(`_${id}.jsonl`)
	)
		return;
	const [root, path] = await Promise.all([
		realpath(join(piAgentDir("pi"), "sessions")).catch(() => null),
		realpath(file).catch(() => null),
	]);
	const inRoot = (candidate: string, session: string) =>
		dirname(dirname(candidate)) === root &&
		basename(candidate).endsWith(`_${session}.jsonl`);
	if (
		!root ||
		!path ||
		!inRoot(path, id) ||
		!(await stat(path).catch(() => null))?.isFile()
	)
		return;
	const child = await header(path);
	if (
		child?.id !== id ||
		typeof child.parentSession !== "string" ||
		child.parentSession.length > 4096 ||
		!isAbsolute(child.parentSession)
	)
		return;
	const owner = await realpath(child.parentSession).catch(() => null);
	if (expectedParentFile && owner !== expectedParentFile) return;
	if (owner) {
		if (
			!inRoot(owner, parentId) ||
			!(await stat(owner).catch(() => null))?.isFile()
		)
			return;
		const parentHeader = await header(owner);
		return parentHeader?.id === parentId ? path : undefined;
	}
	const parentFolder = await realpath(dirname(child.parentSession)).catch(
		() => null,
	);
	const missing = await lstat(child.parentSession).then(
		() => false,
		(error) => error.code === "ENOENT",
	);
	return missing &&
		parentFolder &&
		inRoot(join(parentFolder, basename(child.parentSession)), parentId)
		? path
		: undefined;
}

export async function readPiChildArchives(
	parent: SessionRef,
	index: PiJournalIndex,
	key?: string,
): Promise<FoundSubagent[]> {
	const rootId = hostSessionId(parent);
	if (!rootId || !SESSION_ID.test(rootId)) return [];
	const source = await piSessionFileById(".pi", parent.cwd, rootId);
	if (!source) return [];
	const [root, path] = await Promise.all([
		realpath(join(piAgentDir("pi"), "sessions")).catch(() => null),
		realpath(source).catch(() => null),
	]);
	if (!root || !path || dirname(dirname(path)) !== root) return [];
	const handle = await open(path, "r").catch(() => null);
	if (!handle) return [];
	try {
		if ((await header(path))?.id !== rootId) return [];
		const before = await handle.stat();
		if (!before.isFile()) return [];
		await index.update(handle, path, metadata);
		const current = await stat(path);
		if (
			current.dev !== before.dev ||
			current.ino !== before.ino ||
			current.size < before.size
		)
			return [];
		const result: FoundSubagent[] = [];
		for (const row of index.records(path, key) as FoundSubagent[]) {
			const file = await verifyPiChildTranscript(
				parent,
				row.sessionId,
				row.file,
				path,
			);
			if (file) result.push({ ...row, file });
		}
		return result;
	} finally {
		await handle.close();
	}
}

function metadata(record: Record<string, unknown>): FoundSubagent | undefined {
	if (typeof record.id !== "string") return;
	if (
		(record.status !== "completed" &&
			record.status !== "failed" &&
			record.status !== "stopped") ||
		typeof record.sessionFile !== "string" ||
		record.sessionFile.length > 4096 ||
		typeof record.startedAt !== "number" ||
		!Number.isFinite(record.startedAt) ||
		typeof record.completedAt !== "number" ||
		!Number.isFinite(record.completedAt)
	)
		return;
	const sid = /_([0-9a-f-]{36})\.jsonl$/i.exec(
		basename(record.sessionFile),
	)?.[1];
	if (!sid || !SESSION_ID.test(sid)) return;
	const name =
		typeof record.type === "string" ? record.type.trim().slice(0, 120) : "";
	return {
		key: record.id,
		name: name || record.id,
		agentType: name || null,
		description:
			typeof record.description === "string"
				? record.description.slice(0, 500)
				: null,
		kind: "task",
		state: "done",
		waitStatus: "gone",
		startedAt: record.startedAt,
		updatedAt: record.completedAt,
		finishedAt: record.completedAt,
		callId: null,
		parentKey: null,
		sessionId: sid,
		file: record.sessionFile,
	};
}
