/** Summarizes the last turn in transcript events (used for notifications and pool records). */
import type { TranscriptEvent } from "../transcripts/types.ts";
import { confirmedTouches } from "./ask-core.ts";
import { clean, clip, SUMMARY_MAX, type TurnSummary } from "./push-copy.ts";

/** A message that starts a turn: the operator's, or one Pulsar delivered. */
export function startsTurn(e: TranscriptEvent): boolean {
	if (e.sidechain) return false;
	if (e.role === "peer") return true;
	return (
		e.role === "user" &&
		e.kind === "text" &&
		e.subtype !== "hidden" &&
		e.subtype !== "compacted" &&
		e.subtype !== "interrupted"
	);
}

/** The summary of the last turn in `events` (oldest first). */
export function summarizeTurn(
	events: TranscriptEvent[],
	failed?: boolean,
): TurnSummary {
	let start = -1;
	for (let i = events.length - 1; i >= 0; i--)
		if (startsTurn(events[i]!)) {
			start = i;
			break;
		}
	const out: TurnSummary = {};
	if (start >= 0) {
		const prompt = events[start]!;
		out.startedAt = prompt.ts;
		out.turnId = prompt.id;
	}
	const files = new Set<string>();
	let last = "";
	let error: TranscriptEvent | undefined;
	let providerError: TranscriptEvent | undefined;
	let lastEdit: TranscriptEvent | undefined;
	const turn = events.slice(start + 1).filter((e) => !e.sidechain);
	const results = new Map(
		turn
			.filter((e) => e.kind === "tool_result" && e.tool?.callId)
			.map((e) => [e.tool!.callId, e]),
	);
	for (const e of turn) {
		if (e.kind === "tool_call" && e.tool) {
			const result = results.get(e.tool.callId);
			const touches = confirmedTouches(e, result, null);
			if (touches.length) {
				const completed = result ?? e;
				if (!lastEdit || completed.ts >= lastEdit.ts) lastEdit = completed;
				for (const touch of touches) files.add(touch.path);
			}
		} else if (e.kind === "text" && e.role === "assistant" && e.text.trim()) {
			last = e.text;
			out.event = e.id;
			out.resultAt = e.ts;
		} else if ((e.kind === "system" || e.role === "system") && e.text.trim()) {
			error = e;
			if (e.subtype === "turn_error") providerError = e;
		}
	}
	if (files.size) {
		out.files = files.size;
		out.event ??= lastEdit?.id;
		out.resultAt ??= lastEdit?.ts;
	}
	if (failed ?? Boolean(providerError)) {
		// A failed turn's last message is usually the error itself.
		error = providerError ?? error;
		const raw = error?.text || last;
		if (raw) out.error = clip(clean(raw), SUMMARY_MAX);
		if (error) {
			out.event = error.id;
			out.resultAt = error.ts;
		}
	} else if (last) out.text = clip(clean(last), SUMMARY_MAX);
	return out;
}
