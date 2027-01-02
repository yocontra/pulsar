/** The one connection of a Codex watch to its app-server. */
export type WatchLink =
	/** `failedAt` is the time of a failed attempt, or 0 to connect at once. */
	| { at: "down"; failedAt: number }
	| { at: "dialing" }
	/** The socket is open, but Codex did not answer `initialize` yet. */
	| { at: "handshaking" }
	| { at: "ready" };

export type WatchLinkEvent =
	| { type: "dial"; now: number }
	| { type: "upgraded" }
	| { type: "initialized" }
	| { type: "lost"; now: number };

export const RECONNECT_MS = 10_000;

/** The next state, or null when the event is not allowed in this state. */
//@ verify
//@ ensures \result !== null && \result.at === "dialing" ==> link.at === "down" && event.type === "dial" && event.now - link.failedAt >= RECONNECT_MS
//@ ensures \result !== null && \result.at === "ready" ==> link.at === "handshaking" && event.type === "initialized"
//@ ensures \result !== null && \result.at === "handshaking" ==> link.at === "dialing"
//@ ensures event.type === "lost" && link.at !== "down" ==> \result !== null && \result.at === "down"
//@ ensures link.at === "down" && event.type === "lost" ==> \result === null
//@ ensures (link.at === "dialing" || link.at === "handshaking") && event.type === "lost" ==> \result !== null && \result.at === "down" && (\result.failedAt === event.now || (Number.isNaN(\result.failedAt) && Number.isNaN(event.now)))
export function nextWatchLink(
	link: WatchLink,
	event: WatchLinkEvent,
): WatchLink | null {
	switch (event.type) {
		case "dial":
			return link.at === "down" && event.now - link.failedAt >= RECONNECT_MS
				? { at: "dialing" }
				: null;
		case "upgraded":
			return link.at === "dialing" ? { at: "handshaking" } : null;
		case "initialized":
			return link.at === "handshaking" ? { at: "ready" } : null;
		case "lost":
			switch (link.at) {
				case "down":
					return null;
				case "dialing":
				case "handshaking":
					return { at: "down", failedAt: event.now };
				case "ready":
					// A working connection dropped, so the next sync connects at once.
					return { at: "down", failedAt: 0 };
			}
	}
}
