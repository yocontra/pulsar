export type QuietStatus = "idle" | "unknown";

/**
 * The turn state of one agent. A busy agent that reports a quiet status can
 * start again at once, so it stays busy for others while it is `settling`.
 */
export type StatusState =
	| { kind: "busy" }
	| { kind: "settling"; next: QuietStatus; at: number }
	| { kind: "idle" }
	| { kind: "unknown" }
	| { kind: "gone" };

export type StatusEvent =
	| { type: "busy" }
	/** `settle` is false when the report is certain or already old enough. */
	| { type: "quiet"; status: QuietStatus; at: number; settle: boolean }
	/** The settle time ended without a new turn. */
	| { type: "settled" }
	| { type: "gone" };

/**
 * The next state, or null when the event does not apply to this state. `gone` is
 * final: a session that comes back gets a new agent record in `Registry.upsert`.
 */
//@ verify
//@ ensures state.kind === "gone" ==> \result === null
//@ ensures event.type === "busy" && state.kind !== "gone" ==> \result !== null && \result.kind === "busy"
//@ ensures event.type === "gone" && state.kind !== "gone" ==> \result !== null && \result.kind === "gone"
//@ ensures state.kind === "settling" && \result !== null && \result.kind === "settling" ==> Object.is(\result.at, state.at)
//@ ensures state.kind === "busy" && event.type === "quiet" && event.settle ==> \result !== null && \result.kind === "settling" && Object.is(\result.at, event.at)
//@ ensures event.type === "settled" && state.kind !== "settling" ==> \result === null
export function statusTransition(
	state: StatusState,
	event: StatusEvent,
): StatusState | null {
	if (state.kind === "gone") return null;
	switch (event.type) {
		case "busy":
			return { kind: "busy" };
		case "quiet":
			if (!event.settle) return quiet(event.status);
			if (state.kind === "busy")
				return { kind: "settling", next: event.status, at: event.at };
			// A repeated report does not restart the settle time.
			if (state.kind === "settling")
				return { kind: "settling", next: event.status, at: state.at };
			return quiet(event.status);
		case "settled":
			return state.kind === "settling" ? quiet(state.next) : null;
		case "gone":
			return { kind: "gone" };
	}
}

//@ verify
//@ ensures \result.kind === status
function quiet(status: QuietStatus): StatusState {
	return status === "idle" ? { kind: "idle" } : { kind: "unknown" };
}
