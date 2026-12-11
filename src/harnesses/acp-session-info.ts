import { createHash } from "node:crypto";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { neutralizeHumanTag } from "../human-tag.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import { acpContentText, acpMessageChunk } from "./acp-content.ts";

export function conversationTitle(value: unknown): string {
	if (typeof value !== "string") return "";
	return neutralizeHumanTag(value.slice(0, 2048))
		.replace(/\p{Bidi_Control}/gu, "")
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim()
		.slice(0, 200);
}

export function sessionNotice(
	agentId: string,
	raw: { title?: unknown; severity?: unknown; description?: unknown },
) {
	const title = conversationTitle(raw.title);
	if (!title) return null;
	const severity =
		raw.severity === "warning" || raw.severity === "error"
			? raw.severity
			: "info";
	return {
		agentId,
		title,
		description: conversationTitle(raw.description),
		severity,
	} as const;
}

type CompactionUpdate = Extract<
	SessionUpdate,
	{ sessionUpdate: "compaction_update" | "compaction_summary_chunk" }
>;

export function isCompactionUpdate(
	update: SessionUpdate,
): update is CompactionUpdate {
	return (
		update.sessionUpdate === "compaction_update" ||
		update.sessionUpdate === "compaction_summary_chunk"
	);
}

const compactionLabels = new Map([
	["in_progress", "Compacting conversation"],
	["completed", "Conversation compacted"],
	["failed", "Conversation compaction failed"],
	["cancelled", "Conversation compaction cancelled"],
]);
const MAX_SUMMARY = 8192;

export class AcpCompactions {
	private readonly states = new Map<
		string,
		{ status: string; summary: string; error: string }
	>();

	apply(
		session: string,
		update: CompactionUpdate,
	): Omit<TranscriptEvent, "ts"> | null {
		const id = `acp:compaction:${createHash("sha256").update(update.compactionId).digest("hex")}`;
		const key = JSON.stringify([session, id]);
		const previous = this.states.get(key);
		const state = {
			status: previous?.status ?? "in_progress",
			summary: previous?.summary ?? "",
			error: previous?.error ?? "",
		};
		if (update.sessionUpdate === "compaction_update") {
			state.status = update.status;
			if (update.error !== undefined)
				state.error = (update.error ?? "").slice(0, MAX_SUMMARY);
			if (update.summary !== undefined) {
				state.summary = "";
				for (const block of update.summary ?? []) {
					if (state.summary.length >= MAX_SUMMARY) break;
					const text = acpContentText(block);
					if (text)
						state.summary = (
							state.summary +
							(state.summary ? "\n" : "") +
							text
						).slice(0, MAX_SUMMARY);
				}
			}
		} else {
			state.summary = (state.summary + acpMessageChunk(update.content)).slice(
				0,
				MAX_SUMMARY,
			);
		}
		const label = compactionLabels.get(state.status);
		if (!label) return null;
		this.states.delete(key);
		this.states.set(key, state);
		if (this.states.size > 256)
			this.states.delete(this.states.keys().next().value!);
		return {
			id,
			role: "system",
			kind: "system",
			subtype: state.status === "completed" ? "compacted" : undefined,
			text: label,
			...(state.summary && { compactionSummary: state.summary }),
			...(state.error && { compactionError: state.error }),
		};
	}
}
