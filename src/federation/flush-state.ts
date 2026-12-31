/** The outbox flush of one linked machine. */
export type FlushState =
	| "idle"
	| "running"
	/** Something asked for a flush while one ran. */
	| "again";

export type FlushEvent = "request" | "end";

/** The next state, or null when the event is not allowed. */
export function flushTransition(
	state: FlushState,
	event: FlushEvent,
): FlushState | null {
	switch (event) {
		case "request":
			return state === "idle" ? "running" : "again";
		case "end":
			return state === "idle" ? null : "idle";
	}
}
