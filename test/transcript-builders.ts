import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	hash,
	indexFile,
	logFile,
	type Metadata as StoredAcpChild,
} from "../src/harnesses/acp-child-index.ts";

const DEFAULT_TS = "2026-11-10T12:00:00.000Z";
let seq = 0;

/** Serializes JSONL records (objects or pre-formatted lines) with trailing newline. */
export function jsonl(
	...items: Array<object | string | null | undefined | false>
): string {
	const lines = items
		.filter((x): x is object | string => Boolean(x))
		.map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
	return lines.length ? `${lines.join("\n")}\n` : "";
}

export function claudeUser(
	content: string | unknown[],
	over: Record<string, unknown> = {},
) {
	const id = seq++;
	const { message: msgOver, ...rest } = over;
	return {
		type: "user",
		uuid: `u-${id}`,
		timestamp: DEFAULT_TS,
		...rest,
		message: {
			role: "user",
			content,
			...(msgOver as Record<string, unknown> | undefined),
		},
	};
}

export function claudeAssistant(
	content: string | unknown[],
	over: Record<string, unknown> = {},
) {
	const id = seq++;
	const { message: msgOver, ...rest } = over;
	return {
		type: "assistant",
		uuid: `a-${id}`,
		timestamp: DEFAULT_TS,
		...rest,
		message: {
			id: `msg-${id}`,
			role: "assistant",
			model: "claude-test",
			content:
				typeof content === "string"
					? [{ type: "text", text: content }]
					: content,
			...(msgOver as Record<string, unknown> | undefined),
		},
	};
}

export function claudeToolUse(
	name: string,
	input: Record<string, unknown> = {},
	id = `toolu_${seq++}`,
	extra: Record<string, unknown> = {},
) {
	return { type: "tool_use", id, name, input, ...extra };
}

export function claudeToolResult(
	toolUseId: string,
	content: unknown,
	isError = false,
	extra: Record<string, unknown> = {},
) {
	return {
		type: "tool_result",
		tool_use_id: toolUseId,
		content,
		...(isError ? { is_error: true } : {}),
		...extra,
	};
}

export function codexItem(
	type: string,
	payload: Record<string, unknown>,
	extra: Record<string, unknown> = {},
) {
	return {
		timestamp: DEFAULT_TS,
		type,
		payload,
		...extra,
	};
}

export const codexEvent = (
	payload: Record<string, unknown>,
	extra: Record<string, unknown> = {},
) => codexItem("event_msg", payload, extra);

export const codexResponse = (
	payload: Record<string, unknown>,
	extra: Record<string, unknown> = {},
) => codexItem("response_item", payload, extra);

export function piSession(
	id: string,
	opts: {
		cwd?: string;
		parentSession?: string;
		extra?: Record<string, unknown>;
	} = {},
) {
	return {
		type: "session",
		version: 3,
		id,
		timestamp: DEFAULT_TS,
		cwd: opts.cwd ?? "/work/demo",
		...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
		...opts.extra,
	};
}

export function piEntry(
	role: "user" | "assistant" | "toolResult" | string,
	content: string | unknown[],
	opts: {
		id?: string;
		timestamp?: string;
		message?: Record<string, unknown>;
		extra?: Record<string, unknown>;
	} = {},
) {
	const id = opts.id ?? `m-${seq++}`;
	const normalized =
		typeof content === "string"
			? role === "user"
				? content
				: [{ type: "text", text: content }]
			: content;
	return {
		type: "message",
		id,
		timestamp: opts.timestamp ?? DEFAULT_TS,
		...opts.extra,
		message: {
			role,
			content: normalized,
			...opts.message,
		},
	};
}

export function piToolCall(
	id: string,
	name: string,
	args: Record<string, unknown> = {},
) {
	return { type: "toolCall", id, name, arguments: args };
}

export function piToolResult(
	toolCallId: string,
	toolName: string,
	content: string | unknown[],
	opts: {
		id?: string;
		timestamp?: string;
		isError?: boolean;
		details?: Record<string, unknown>;
	} = {},
) {
	return piEntry(
		"toolResult",
		typeof content === "string" ? [{ type: "text", text: content }] : content,
		{
			id: opts.id,
			timestamp: opts.timestamp,
			message: {
				toolCallId,
				toolName,
				...(opts.isError !== undefined ? { isError: opts.isError } : {}),
				...(opts.details ? { details: opts.details } : {}),
			},
		},
	);
}

export function acpChildRecord(
	keyOrSessionId: string,
	over: Partial<StoredAcpChild> & Record<string, unknown> = {},
): StoredAcpChild {
	return {
		...over,
		key: over.key ?? hash(keyOrSessionId),
		sessionId: over.sessionId ?? keyOrSessionId,
		parentKey: over.parentKey ?? null,
		name: over.name ?? keyOrSessionId,
		kind: over.kind ?? "session",
		state: over.state ?? "done",
		startedAt: over.startedAt ?? 1,
		updatedAt: over.updatedAt ?? 2,
		finishedAt: over.finishedAt === undefined ? 2 : over.finishedAt,
		callId: over.callId ?? null,
		cwd: over.cwd ?? null,
		agentType: over.agentType ?? null,
		description: over.description ?? null,
	};
}

/** Writes ACP child index entries (and optional JSONL log files) under `PULSAR_HOME`. */
export function seedAcpChildren(
	harness: string,
	rootSessionId: string,
	children: StoredAcpChild[],
	logs: Record<string, string | Array<object | string>> = {},
) {
	const indexPath = indexFile(harness, rootSessionId);
	mkdirSync(dirname(indexPath), { recursive: true });
	writeFileSync(indexPath, JSON.stringify(children));
	for (const [key, content] of Object.entries(logs)) {
		const path = logFile(harness, rootSessionId, key);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			typeof content === "string" ? content : jsonl(...content),
		);
	}
	return indexPath;
}
