import type { ReceiptState } from "./types.ts";

export type ReceiptEvent =
	/** A push, a peer or the agent reports the state `to` for one delivery attempt. */
	| {
			type: "report";
			to: ReceiptState;
			attempt: "earlier" | "same" | "later";
			/** The report is not older than the stored receipt. */
			newer: boolean;
	  }
	| { type: "inbox_read" }
	| { type: "reply" }
	| { type: "withdraw" }
	| { type: "transcript_confirmed" }
	| { type: "provider_reserved" }
	| { type: "provider_released" }
	| { type: "provider_confirmed" }
	| { type: "daemon_restarted" };

/** The next state of a receipt, or null when the event must not change it. */
export function receiptTransition(
	from: ReceiptState,
	event: ReceiptEvent,
): ReceiptState | null {
	switch (event.type) {
		case "report":
			if (event.attempt === "earlier") return null;
			if (event.attempt === "later")
				return from === "unknown" ? null : event.to;
			return sameAttempt(from, event.to, event.newer) ? event.to : null;
		case "inbox_read":
			return from === "queued" || from === "delivered" || from === "held"
				? "read"
				: null;
		case "reply":
			return isClosed(from) ? null : "replied";
		case "withdraw":
			return from === "queued" || from === "held" ? "withdrawn" : null;
		case "transcript_confirmed":
			return from === "sent" ? "delivered" : null;
		case "provider_reserved":
			return from === "queued" || from === "sent" ? "sent" : null;
		case "provider_released":
			return from === "sent" ? "queued" : null;
		case "provider_confirmed":
			return from === "sent" || from === "unknown" ? "delivered" : null;
		case "daemon_restarted":
			return from === "sent" ? "unknown" : null;
		default:
			return event satisfies never;
	}
}

function sameAttempt(
	from: ReceiptState,
	to: ReceiptState,
	newer: boolean,
): boolean {
	switch (from) {
		case "queued":
		case "held":
		case "sent":
			return true;
		// The session has the message, so its delivery is not unknown.
		case "delivered":
			return to !== "unknown";
		// The agent took the message itself. The result of a push that ends later
		// must not put it back into the inbox. A retry uses a later attempt.
		case "read":
			return to !== "unknown" && !isInTransit(to);
		case "acked":
			return to !== "unknown" && !isInTransit(to) && to !== "read";
		// The clock of a peer can be behind, so any proof counts here.
		case "failed":
			return to === "unknown" || isProof(to);
		case "unknown":
			return newer && isProof(to);
		case "replied":
			return to === "done";
		case "done":
		case "nacked":
		case "expired":
		case "dead":
		case "withdrawn":
		case "refused":
			return false;
		default:
			return from satisfies never;
	}
}

/** States that say how far a push got, not what the agent did. */
function isInTransit(state: ReceiptState): boolean {
	return (
		state === "queued" ||
		state === "held" ||
		state === "sent" ||
		state === "delivered"
	);
}

/** States that prove that the session got the message. */
function isProof(state: ReceiptState): boolean {
	return (
		state === "delivered" ||
		state === "read" ||
		state === "acked" ||
		state === "replied" ||
		state === "done"
	);
}

function isClosed(state: ReceiptState): boolean {
	return (
		state === "done" ||
		state === "nacked" ||
		state === "expired" ||
		state === "dead" ||
		state === "withdrawn" ||
		state === "refused"
	);
}
