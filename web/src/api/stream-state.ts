export const RETRY_MS = 1000;
const MAX_RETRY_MS = 15_000;

/**
 * The connection of the event stream. `gen` names one attempt: a late result of
 * an earlier attempt has another number. `retryMs` is the next wait.
 */
export type StreamLink =
	| { kind: "connecting" | "open"; gen: number; retryMs: number }
	| { kind: "waiting"; gen: number; retryMs: number; waitMs: number }
	| { kind: "closed" };

export type StreamLinkEvent =
	| { type: "answered"; gen: number }
	/** An error, the end of the stream, or silence. */
	| { type: "failed"; gen: number; retryAfterMs?: number }
	| { type: "timer" }
	| { type: "nudge" }
	| { type: "close" };

export const firstLink: StreamLink = {
	kind: "connecting",
	gen: 1,
	retryMs: RETRY_MS,
};

/** The next connection state, or null when the event is not allowed. */
export function linkNext(
	link: StreamLink,
	e: StreamLinkEvent,
): StreamLink | null {
	if (link.kind === "closed") return null;
	const { kind, gen } = link;
	switch (e.type) {
		case "answered":
			return kind === "connecting" && e.gen === gen
				? { kind: "open", gen, retryMs: RETRY_MS }
				: null;
		case "failed": {
			if (kind === "waiting" || e.gen !== gen) return null;
			const waitMs = e.retryAfterMs ?? link.retryMs;
			const retryMs = Math.min(waitMs * 2, MAX_RETRY_MS);
			return { kind: "waiting", gen, retryMs, waitMs };
		}
		case "timer":
			return kind === "waiting"
				? { kind: "connecting", gen: gen + 1, retryMs: link.retryMs }
				: null;
		case "nudge":
			return { kind: "connecting", gen: gen + 1, retryMs: RETRY_MS };
		case "close":
			return { kind: "closed" };
	}
}
