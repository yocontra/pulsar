import { handoffInstructions } from "../../../../src/handoff-text.ts";
import { redactSecrets } from "../../../../src/search/redact.ts";
import type { HandoffSource } from "../../session/handoff.ts";

/**
 * The two parts of a handoff: the instructions the next agent's tools need,
 * and the note the user reviews and edits.
 */
export function handoffParts(
	source: HandoffSource,
	extra: { quote?: string; outstanding?: string } = {},
) {
	let technical = handoffInstructions({
		id: source.address || source.id,
		name: source.name,
		harness: source.harness,
		machine: source.machine || "this machine",
		cwd: source.cwd,
		state: source.state ?? "unknown",
	});
	// An agent that continues the conversation itself does not need this.
	if (extra.outstanding)
		technical += `\n\nIt is waiting for an answer: ${redactSecrets(extra.outstanding).slice(0, 600)}`;
	return {
		technical,
		note: extra.quote
			? `Selected historical diff quote:\n\n${extra.quote}`
			: "",
	};
}

/** The text that is sent: the instructions, then the note when there is one. */
export function handoffBody(technical: string, note: string) {
	return note.trim() ? `${technical}\n\n${note}` : technical;
}

/** The note of a saved send from before the two parts were kept apart. */
export function noteOf(body: string, technical: string) {
	return body.startsWith(technical)
		? body.slice(technical.length).trimStart()
		: body;
}

export function handoffMessage(
	source: HandoffSource,
	extra: { quote?: string; outstanding?: string } = {},
) {
	const parts = handoffParts(source, extra);
	return handoffBody(parts.technical, parts.note);
}
