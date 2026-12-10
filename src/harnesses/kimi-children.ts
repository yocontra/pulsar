import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
	attachImages,
	callEvent,
	contentImages,
	contentText,
	jsonLines,
	obj,
	resultEvents,
	str,
	toMs,
} from "../transcripts/summary.ts";
import type { ParseState, TranscriptEvent } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import { kimiUsageDir } from "../usage/kimi.ts";
import { tailAsync } from "../util.ts";
import {
	listAcpAndNativeChildren,
	managedAcpSubagentDriver,
} from "./acp-child-index.ts";
import {
	KIMI_CHILD,
	KIMI_SESSION,
	kimiTaskTitle,
	readKimiAgents,
} from "./kimi-state.ts";
import { sortSubagentRows, subagentRow } from "./shared.ts";
import type { FoundSubagent } from "./types.ts";

async function sessionDir(agent: Agent) {
	if (!agent.sessionId || !KIMI_SESSION.test(agent.sessionId)) return null;
	const root = kimiUsageDir();
	const workspaces = await readdir(root, { withFileTypes: true }).catch(
		() => [],
	);
	let found: string | null = null;
	for (const w of workspaces) {
		if (!w.isDirectory() || !w.name.startsWith("wd_")) continue;
		const directory = join(root, w.name, agent.sessionId);
		if (!(await lstat(directory).catch(() => null))?.isDirectory()) continue;
		if (found) return null;
		found = directory;
	}
	return found;
}

/** Kimi appends a Read instruction for each upload to the model input. Its
 * origin receipt identifies the generated text without changing user prose. */
function promptText(input: unknown, origin: unknown): string {
	const receipts = obj(origin)?.attachments;
	if (!Array.isArray(input) || !Array.isArray(receipts))
		return contentText(input);
	const labels = new Map<string, string>();
	for (const item of receipts) {
		const receipt = obj(item);
		if (!receipt) continue;
		const { name, mediaType, size, path } = receipt;
		if (
			typeof name !== "string" ||
			typeof mediaType !== "string" ||
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size < 0 ||
			typeof path !== "string"
		)
			continue;
		labels.set(
			`Attached file "${name}" (${mediaType}, ${size} bytes): ${path} — open it with the Read tool`,
			`Attached file: ${name} (${size} bytes)`,
		);
	}
	return contentText(
		input.map((part) => {
			const text = obj(part)?.text;
			const label = typeof text === "string" && labels.get(text);
			return label ? { type: "text", text: label } : part;
		}),
	);
}

function parseChild(key: string, chunk: string, state: ParseState) {
	const out: TranscriptEvent[] = [];
	for (const row of jsonLines(chunk)) {
		if (row.agentId !== key) continue;
		const ts = toMs(row.time);
		if (row.type === "turn.prompt") {
			const text = promptText(row.input, row.origin);
			const id = str(row.promptId);
			const images = contentImages(row.input, ["input"]);
			if (id && (text || images.length)) {
				const event: TranscriptEvent = {
					id,
					ts,
					role: "user",
					kind: "text",
					text,
				};
				attachImages(state, event, images);
				out.push(event);
			}
			continue;
		}
		const e = row.type === "context.append_loop_event" && obj(row.event);
		if (!e) continue;
		const id = str(e.uuid);
		const callId = str(e.toolCallId);
		if (e.type === "content.part" && id) {
			const part = obj(e.part);
			const text = str(part?.text) ?? str(part?.thinking);
			if (
				text &&
				(part?.type === "text" ||
					part?.type === "think" ||
					part?.type === "thinking")
			)
				out.push({
					id,
					ts,
					role: "assistant",
					kind: part.type === "text" ? "text" : "thinking",
					text,
				});
		} else if (e.type === "tool.call" && callId && typeof e.name === "string") {
			out.push(
				callEvent(
					state,
					{ id: id ?? `call:${callId}`, ts },
					e.name,
					callId,
					e.args,
				),
			);
		} else if (e.type === "tool.result" && callId) {
			const r = obj(e.result);
			out.push(
				...resultEvents(
					state,
					{ id: `result:${callId}`, ts },
					callId,
					contentText(r?.output),
					typeof r?.isError === "boolean" ? r.isError : undefined,
				),
			);
		}
	}
	return out;
}

async function nativeChildren(agent: Agent, onlyKey?: string) {
	const directory = await sessionDir(agent);
	if (!directory || !agent.sessionId) return [];
	const roster = await readKimiAgents(directory, agent.sessionId);
	const canonical = await realpath(directory);
	const rows: FoundSubagent[] = [];
	const starts = new Map<string, Record<string, unknown>>();
	const titles = new Map<string, string>();
	const parentKeys = new Set(
		Array.from(roster.entries(), ([key, child]) =>
			!onlyKey || onlyKey === key ? child.parentAgentId : null,
		).filter((key): key is string => !!key),
	);
	for (const parentKey of parentKeys) {
		const parentJournal = join(directory, "agents", parentKey, "wire.jsonl");
		if (
			(await realpath(parentJournal).catch(() => null)) !==
			join(canonical, "agents", parentKey, "wire.jsonl")
		)
			continue;
		for (const event of jsonLines(await tailAsync(parentJournal))) {
			if (
				event.type === "subagent.spawned" &&
				typeof event.subagentId === "string" &&
				event.parentAgentId === parentKey &&
				parentKey === roster.get(event.subagentId)?.parentAgentId
			) {
				starts.set(event.subagentId, event);
				const title = kimiTaskTitle(event.description);
				if (title && !titles.has(event.subagentId))
					titles.set(event.subagentId, title);
			}
		}
	}
	for (const [key, child] of roster) {
		if (onlyKey && key !== onlyKey) continue;
		const file = join(directory, "agents", key, "wire.jsonl");
		if (
			(await realpath(file).catch(() => null)) !==
			join(canonical, "agents", key, "wire.jsonl")
		)
			continue;
		const info = await lstat(file).catch(() => null);
		if (!info?.isFile()) continue;
		const tail = jsonLines(await tailAsync(file)).filter(
			(r) => r.agentId === key,
		);
		const turn = tail.findLast(
			(r) => r.type === "turn.ended" || r.type === "turn.prompt",
		);
		const finished = turn?.type === "turn.ended";
		const profile = tail.findLast((r) => r.type === "profile.bind");
		const start = starts.get(key);
		rows.push(
			subagentRow({
				key,
				name: titles.get(key) ?? child.profileName ?? key,
				agentType: child.profileName ?? null,
				kind: "task",
				description: str(start?.description)?.slice(0, 512) ?? null,
				state: finished ? "done" : turn ? "running" : "unknown",
				startedAt: toMs(start?.time, info.birthtimeMs),
				updatedAt: info.mtimeMs,
				finishedAt: finished ? toMs(turn.time, info.mtimeMs) : null,
				callId: str(start?.parentToolCallId) ?? null,
				parentKey: child.parentAgentId === "main" ? null : child.parentAgentId,
				file,
				model: str(profile?.modelAlias) ?? str(start?.model) ?? null,
			}),
		);
	}
	return sortSubagentRows(rows);
}

export const kimiManagedChildren: typeof managedAcpSubagentDriver = {
	label: "Kimi Code",
	subagents: {
		async list(agent) {
			const rows = await listAcpAndNativeChildren(agent, nativeChildren);
			const prefix = `${agent.sessionId}/agents/`;
			const scoped = new Set(
				rows.flatMap((row) =>
					row.sessionId?.startsWith(prefix)
						? [row.sessionId.slice(prefix.length)]
						: [],
				),
			);
			return rows.filter((row) => row.sessionId || !scoped.has(row.key));
		},
		async transcript(agent, child) {
			if (!KIMI_CHILD.test(child.key))
				return managedAcpSubagentDriver.subagents!.transcript!(agent, child);
			const current = (await nativeChildren(agent, child.key)).find(
				(r) => r.key === child.key,
			);
			if (!current?.file || current.file !== child.file) return null;
			return {
				source: { kind: "file", path: current.file },
				parse: (chunk, state) => parseChild(child.key, chunk, state),
			};
		},
	},
};
