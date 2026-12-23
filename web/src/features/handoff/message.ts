import { redactSecrets } from "../../../../src/search/redact.ts";
import { handoffInstructions } from "../../../../src/service/inspect.ts";
import type { HandoffSource } from "../../session/handoff.ts";

/**
 * The two parts of a handoff: the instructions the next agent's tools need,
 * and the note the user reviews and edits.
 */
export function handoffParts(
	source: HandoffSource,
	extra: { quote?: string; outstanding?: string } = {},
) {
	const technical = handoffInstructions({
		id: source.address || source.id,
		name: source.name,
		harness: source.harness,
		machine: source.machine || "this machine",
		cwd: source.cwd,
		state: source.state ?? "unknown",
	});
	const note: string[] = [];
	if (extra.outstanding)
		note.push(
			`It is waiting for an answer: ${redactSecrets(extra.outstanding).slice(0, 600)}`,
		);
	if (extra.quote)
		note.push(`Selected historical diff quote:\n\n${extra.quote}`);
	return { technical, note: note.join("\n\n") };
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
