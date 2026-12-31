export type QuietStatus = "idle" | "unknown";

/**
 * The turn state of one agent. A busy agent that reports a quiet status can
 * start again at once, so it stays busy for others while it is `settling`.
 */
export type StatusState =
	| { kind: "busy" }
	| { kind: "settling"; next: QuietStatus; at: number }
	| { kind: QuietStatus }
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
export function statusTransition(
	state: StatusState,
	event: StatusEvent,
): StatusState | null {
	if (state.kind === "gone") return null;
	switch (event.type) {
		case "busy":
			return { kind: "busy" };
		case "quiet":
			if (!event.settle) return { kind: event.status };
			if (state.kind === "busy")
				return { kind: "settling", next: event.status, at: event.at };
			// A repeated report does not restart the settle time.
			if (state.kind === "settling")
				return { kind: "settling", next: event.status, at: state.at };
			return { kind: event.status };
		case "settled":
			return state.kind === "settling" ? { kind: state.next } : null;
		case "gone":
			return { kind: "gone" };
		default:
			return event satisfies never;
	}
}
