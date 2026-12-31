import type { InterruptResult } from "../http/wire.ts";

/** One Stop of one turn. The first answer stays until the turn is replaced. */
export type StopState =
	| { at: "idle" }
	| { at: "sent" }
	| { at: "answered"; result: InterruptResult }
	| { at: "failed" };

export type StopEvent =
	| { type: "send" }
	/** The turn ended. A provider can give no stop reason. */
	| { type: "ended"; reason: string }
	| { type: "timeout" }
	| { type: "rejected" };

function endedResult(reason: string): InterruptResult {
	if (reason === "cancelled") return "interrupted";
	return reason ? "not-running" : "pending";
}

function afterSend(event: StopEvent): StopState | null {
	switch (event.type) {
		case "send":
			return null;
		case "ended":
			return { at: "answered", result: endedResult(event.reason) };
		case "timeout":
			return { at: "answered", result: "pending" };
		case "rejected":
			return { at: "failed" };
	}
}

/** The next state, or null when the event changes nothing. */
export function nextStop(state: StopState, event: StopEvent): StopState | null {
	switch (state.at) {
		case "idle":
			// The turn can end before anyone stops it.
			return event.type === "send" ? { at: "sent" } : null;
		case "sent":
			return afterSend(event);
		case "answered":
		case "failed":
			return null;
	}
}
