import type { SendRequest, SendResult } from "../../api/types.ts";

/** The line below the field after an operation ended. */
export type SendNote =
	| { kind: "error"; text: string; retry?: SendRequest }
	| { kind: "ran"; command: string; detail?: string };

/**
 * The composer runs one operation at a time: a message or a slash command.
 * `op` is the number of the newest one. An idle composer can still wait for
 * the receipt of that operation, because the field is free as soon as the chat
 * shows the message.
 */
export type SendState =
	| { kind: "idle"; op: number; note: SendNote | null }
	/** The recipients are counted. */
	| { kind: "checking"; op: number }
	/** The operator must confirm. `drift`: the recipients changed since. */
	| { kind: "confirm"; op: number; dry: SendResult; drift: boolean }
	| { kind: "sending"; op: number };

export type SendEvent =
	/** The composer has a new target. */
	| { type: "reset" }
	/** The draft cannot be sent, so no operation starts. */
	| { type: "refuse"; text: string }
	| { type: "check" }
	/** A new operation, or the one that was checked or confirmed. */
	| { type: "send" }
	/** The chat shows the message, and the receipt comes later. */
	| { type: "shown"; op: number }
	| { type: "ask"; op: number; dry: SendResult }
	| { type: "cancel" }
	| { type: "end"; op: number; note: SendNote | null };

export const SEND_IDLE: SendState = { kind: "idle", op: 0, note: null };

/** The next state, or null when the event is late or not allowed. */
export function sendTransition(
	state: SendState,
	event: SendEvent,
): SendState | null {
	const { kind, op } = state;
	switch (event.type) {
		case "reset":
			return kind === "idle" && !op && !state.note
				? state
				: { kind: "idle", op: op + 1, note: null };
		case "refuse":
			return kind === "idle"
				? { kind, op, note: { kind: "error", text: event.text } }
				: null;
		case "check":
			return kind === "idle" ? { kind: "checking", op: op + 1 } : null;
		case "send":
			if (kind === "sending") return null;
			return { kind: "sending", op: kind === "idle" ? op + 1 : op };
		case "shown":
			return kind === "sending" && event.op === op
				? { kind: "idle", op, note: null }
				: null;
		case "ask":
			return kind !== "confirm" && event.op === op
				? { kind: "confirm", op, dry: event.dry, drift: kind !== "checking" }
				: null;
		case "cancel":
			return kind === "confirm" ? { kind: "idle", op, note: null } : null;
		case "end":
			if (event.op !== op) return null;
			// The chat already shows how a message in the background ended.
			return kind === "idle" ? state : { kind: "idle", op, note: event.note };
	}
}
