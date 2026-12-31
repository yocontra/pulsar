/** The connection of a pi or omp extension to the daemon. */
export type LinkState =
	| { state: "idle" }
	/** `step`: how long to wait when this try fails. */
	| { state: "connecting"; step: number }
	| { state: "bound" }
	/** A timer runs. A higher `step` waits longer. */
	| { state: "waiting"; step: number }
	/** This daemon cannot serve the session. Do not try again. */
	| { state: "unsupported" }
	| { state: "stopped" };

export type LinkEvent =
	/** Connect now, without the timer. */
	| { type: "open" }
	| { type: "timer" }
	| { type: "bound" }
	/** `claimed`: another connection has the session. */
	| { type: "failed"; claimed: boolean }
	| { type: "lost" }
	| { type: "unsupported" }
	| { type: "stop" };

const MAX_STEP = 10;

/** The next state, or null when the event is not allowed. */
export function linkTransition(
	link: LinkState,
	event: LinkEvent,
): LinkState | null {
	switch (event.type) {
		case "open":
			if (link.state === "idle") return { state: "connecting", step: 0 };
			return link.state === "waiting"
				? { state: "connecting", step: link.step }
				: null;
		case "timer":
			return link.state === "waiting"
				? { state: "connecting", step: Math.min(link.step + 1, MAX_STEP) }
				: null;
		case "bound":
			return link.state === "connecting" ? { state: "bound" } : null;
		case "failed": {
			if (link.state !== "connecting") return null;
			const extra = event.claimed && link.step > 0 ? 2 : 0;
			return { state: "waiting", step: Math.min(link.step + extra, MAX_STEP) };
		}
		case "lost":
			// A try that is not complete reports its own end.
			return link.state === "bound" ? { state: "waiting", step: 0 } : null;
		case "unsupported":
			return link.state === "connecting" ? { state: "unsupported" } : null;
		case "stop":
			return link.state === "stopped" ? null : { state: "stopped" };
	}
}
