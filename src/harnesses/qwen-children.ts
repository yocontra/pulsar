import { constants } from "node:fs";
import { open, opendir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { parsePush } from "../push-frame.ts";
import {
	callEvent,
	jsonLines,
	obj,
	pushEvent,
	resultEvents,
	str,
	toMs,
} from "../transcripts/summary.ts";
import type { ParseState, TranscriptEvent } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import {
	hash,
	logFile,
	MAX_CHILDREN,
	managedAcpSubagentDriver,
} from "./acp-child-index.ts";
import { qwenProject } from "./acp-qwen-steering.ts";
import { lstatOrNull, realpathOrNull } from "./shared.ts";
import type { FoundSubagent } from "./types.ts";

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ACTOR = /^[\w.-]{1,180}$/;

export async function qwenChildDirectory(agent: Agent) {
	if (!agent.cwd || !agent.sessionId || !UUID.test(agent.sessionId)) return;
	const project = await qwenProject(agent.cwd, process.env);
	const dir = join(
		await realpath(project.directory),
		"subagents",
		agent.sessionId,
	);
	if ((await realpath(dir)) !== dir) return;
	return { dir, cwd: project.canonical, root: agent.sessionId };
}

type Directory = NonNullable<Awaited<ReturnType<typeof qwenChildDirectory>>>;

async function header(path: string, firstLine: boolean) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const info = await file.stat();
		const limit = firstLine ? 256 * 1024 : 64 * 1024;
		if (!info.isFile() || !info.size || (!firstLine && info.size > limit))
			return;
		const size = Math.min(info.size, limit);
		let chunk = Buffer.alloc(firstLine ? Math.min(size, 4096) : size);
		let read = await file.read(chunk, 0, chunk.length, 0);
		let end = firstLine
			? chunk.subarray(0, read.bytesRead).indexOf(10)
			: read.bytesRead;
		if (firstLine && end < 0 && read.bytesRead < size) {
			const prefix = chunk.subarray(0, read.bytesRead);
			chunk = Buffer.alloc(size);
			prefix.copy(chunk);
			read = await file.read(
				chunk,
				prefix.length,
				size - prefix.length,
				prefix.length,
			);
			end = chunk.subarray(0, prefix.length + read.bytesRead).indexOf(10);
		}
		if (end > 0)
			return JSON.parse(chunk.toString("utf8", 0, end)) as Record<
				string,
				unknown
			>;
	} finally {
		await file.close();
	}
}

type ChildRow = FoundSubagent & { parentActor: string | null };

async function childRow(
	source: Directory,
	id: string,
): Promise<ChildRow | undefined> {
	const prefix = join(source.dir, `agent-${id}`);
	const file = `${prefix}.jsonl`;
	const m = await header(`${prefix}.meta.json`, false);
	if (
		!m ||
		m.agentId !== id ||
		m.parentSessionId !== source.root ||
		typeof m.agentType !== "string" ||
		typeof m.toolUseId !== "string" ||
		!m.agentType ||
		!m.toolUseId ||
		id !== `${m.agentType}-${m.toolUseId}` ||
		!(
			m.parentAgentId === null ||
			(typeof m.parentAgentId === "string" && ACTOR.test(m.parentAgentId))
		)
	)
		return;
	const j = await header(file, true);
	if (
		!j ||
		j.sessionId !== source.root ||
		j.cwd !== source.cwd ||
		j.agentId !== id ||
		j.isSidechain !== true ||
		typeof j.uuid !== "string" ||
		!j.uuid
	)
		return;
	const started = Date.parse(String(m.createdAt));
	const updated = Date.parse(String(m.lastUpdatedAt));
	if (!Number.isFinite(started) || !Number.isFinite(updated)) return;
	const done = ["completed", "cancelled", "failed"].includes(String(m.status));
	const description =
		typeof m.description === "string"
			? m.description.trim().slice(0, 800)
			: null;
	return {
		key: hash(id),
		sessionId: id,
		parentKey: m.parentAgentId && hash(m.parentAgentId),
		callId: m.toolUseId,
		name: description?.slice(0, 160) || m.agentType,
		kind: "session",
		agentType: m.agentType,
		description,
		startedAt: started,
		updatedAt: updated,
		finishedAt: done ? updated : null,
		state: done ? "done" : "unknown",
		file,
		cwd: source.cwd,
		historyOnly: true,
		qwenBackgroundTask:
			m.parentAgentId === null &&
			m.isBackgrounded === true &&
			["running", "paused", "completed"].includes(String(m.status)),
		parentActor: m.parentAgentId,
	};
}

async function qwenSavedChildren(
	agent: Agent,
	key?: string,
): Promise<FoundSubagent[]> {
	const source = await qwenChildDirectory(agent);
	if (!source) return [];
	const names = new Set<string>();
	for await (const f of await opendir(source.dir)) {
		if (
			!f.isFile() ||
			!f.name.startsWith("agent-") ||
			!f.name.endsWith(".meta.json")
		)
			continue;
		const id = f.name.slice(6, -10);
		if (ACTOR.test(id)) names.add(id);
		if (names.size > 4096) return [];
	}
	const pending = new Map<string, Promise<ChildRow | undefined>>();
	const result: FoundSubagent[] = [];
	for (const id of names) {
		if (key && hash(id) !== key) continue;
		const chain = new Set<string>();
		let next: string | null = id;
		let selected: FoundSubagent | undefined;
		while (
			next !== null &&
			names.has(next) &&
			!chain.has(next) &&
			chain.size < 32
		) {
			chain.add(next);
			const read: Promise<ChildRow | undefined> =
				pending.get(next) ?? childRow(source, next).catch(() => undefined);
			pending.set(next, read);
			const item = await read;
			if (!item) break;
			const { parentActor, ...found }: ChildRow = item;
			selected ??= found;
			next = parentActor;
		}
		if (next === null && selected) result.push(selected);
	}
	return result
		.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
		.slice(0, MAX_CHILDREN);
}

export function qwenChildEvents(
	chunk: string,
	state: ParseState,
	root: string,
	actor: string,
	cwd: string,
) {
	const events: TranscriptEvent[] = [];
	for (const row of jsonLines(chunk)) {
		if (
			row.sessionId !== root ||
			row.agentId !== actor ||
			row.cwd !== cwd ||
			row.isSidechain !== true ||
			!str(row.uuid)
		)
			continue;
		const parts = obj(row.message)?.parts;
		if (!Array.isArray(parts)) continue;
		for (const [i, part] of parts.entries()) {
			const p = obj(part);
			if (!p) continue;
			const base = { id: `qwen:${row.uuid}:${i}`, ts: toMs(row.timestamp) };
			const call = obj(p.functionCall);
			const result = obj(p.functionResponse);
			if (
				row.type === "assistant" &&
				call &&
				typeof call.name === "string" &&
				typeof call.id === "string"
			) {
				events.push(callEvent(state, base, call.name, call.id, call.args));
			} else if (
				row.type === "tool_result" &&
				result &&
				typeof result.id === "string"
			) {
				const response = obj(result.response);
				const output = response?.error ?? response?.output ?? response;
				events.push(
					...resultEvents(
						state,
						base,
						result.id,
						typeof output === "string"
							? output
							: (JSON.stringify(output) ?? ""),
						response?.error != null,
						str(result.name),
					),
				);
			} else if (
				(row.type === "assistant" || row.type === "user") &&
				typeof p.text === "string" &&
				p.text
			) {
				const pushed = row.type === "user" && parsePush(p.text);
				events.push(
					pushed
						? pushEvent(base, pushed)
						: {
								...base,
								role: row.type,
								kind: p.thought === true ? "thinking" : "text",
								text: p.text,
							},
				);
			}
		}
	}
	return events;
}

async function list(agent: Agent, key?: string) {
	const [announced, native] = await Promise.all([
		managedAcpSubagentDriver.subagents!.list(agent),
		qwenSavedChildren(agent, key).catch(() => []),
	]);
	const keys = new Set(announced.map((c) => c.key));
	const tasks = new Set(
		native.filter((c) => c.qwenBackgroundTask).map((c) => c.key),
	);
	return [
		...announced
			.filter((c) => !key || c.key === key)
			.map((c) =>
				tasks.has(c.key) && !c.parentKey
					? { ...c, qwenBackgroundTask: true }
					: c,
			),
		...native.filter((c) => !keys.has(c.key)),
	];
}

export const qwenManagedChildren: typeof managedAcpSubagentDriver = {
	...managedAcpSubagentDriver,
	subagents: {
		...managedAcpSubagentDriver.subagents!,
		list,
		archive: list,
		async stamp(agent) {
			const [index, native] = await Promise.all([
				managedAcpSubagentDriver.subagents!.stamp!(agent),
				qwenChildDirectory(agent)
					.then(async (s) => s && (await stat(s.dir)).mtimeMs)
					.catch(() => null),
			]);
			return index || native ? `${index ?? ""}/${native ?? ""}` : null;
		},
		async transcript(agent, child) {
			const fallback = () =>
				agent.sessionId &&
				child.file === logFile(agent.harness, agent.sessionId, child.key)
					? managedAcpSubagentDriver.subagents!.transcript!(agent, child)
					: null;
			const source = await qwenChildDirectory(agent).catch(() => null);
			const actor = child.sessionId;
			if (!source || !actor || !ACTOR.test(actor) || hash(actor) !== child.key)
				return fallback();
			const path = join(source.dir, `agent-${actor}.jsonl`);
			if (
				(await realpathOrNull(path)) !== path ||
				!(await lstatOrNull(path))?.isFile()
			)
				return fallback();
			return {
				source: { kind: "file", path },
				parse: (chunk, state) =>
					qwenChildEvents(chunk, state, source.root, actor, source.cwd),
			};
		},
	},
};
