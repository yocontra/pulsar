/** The daemon connection of one MCP session. Times are in milliseconds. */
export type SessionLink =
	/** Not connected, and nothing is scheduled. The next call connects. */
	| { at: "offline" }
	/** The connection was lost. One timer connects again after `delay`. */
	| { at: "waiting"; delay: number }
	/**
	 * `retry` is the last reconnect delay, or 0 for a first attempt.
	 * `refusal` is the delay of an earlier refusal, or 0.
	 * `dropped` means that the socket closed during this attempt.
	 */
	| { at: "connecting"; retry: number; refusal: number; dropped: boolean }
	| { at: "online" }
	/** The daemon refused this session. No attempt starts before `until`. */
	| { at: "refused"; until: number; delay: number }
	| { at: "closed" };

export type SessionLinkEvent =
	| { type: "connect"; now: number }
	/** The daemon accepted `hello`. */
	| { type: "greeted" }
	| { type: "refused"; now: number }
	| { type: "failed" }
	/** The socket closed. */
	| { type: "dropped" }
	| { type: "close" };

export const FIRST_RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;
const FIRST_REFUSAL_MS = 1000;
const MAX_REFUSAL_MS = 60_000;

/** The next state, or null when the event changes nothing. */
//@ verify
//@ ensures link.at === "closed" ==> \result === null
//@ ensures link.at === "refused" && event.type === "connect" && event.now < link.until ==> \result === null
//@ ensures link.at === "connecting" && event.type === "connect" ==> \result === null
//@ ensures event.type === "close" && link.at !== "closed" ==> \result !== null && \result.at === "closed"
//@ ensures event.type === "refused" && \result !== null ==> \result.at === "refused" && \result.until === event.now + \result.delay && FIRST_REFUSAL_MS <= \result.delay && \result.delay <= MAX_REFUSAL_MS || (link.at === "connecting" && link.refusal !== 0 && link.refusal < FIRST_REFUSAL_MS)
//@ ensures link.at === "connecting" && link.refusal === 0 && link.retry === 0 && !link.dropped && event.type === "failed" ==> \result !== null && \result.at === "offline"
//@ ensures link.at === "connecting" && 0 <= link.retry && link.retry <= MAX_RETRY_MS && event.type === "failed" && \result !== null && \result.at === "waiting" ==> link.retry <= \result.delay && 0 < \result.delay && \result.delay <= MAX_RETRY_MS
export function nextSessionLink(
	link: SessionLink,
	event: SessionLinkEvent,
): SessionLink | null {
	if (link.at === "closed") return null;
	switch (event.type) {
		case "connect": {
			if (link.at === "connecting") return null;
			if (link.at === "refused" && !(event.now >= link.until)) return null;
			return {
				at: "connecting",
				retry: link.at === "waiting" ? link.delay : 0,
				refusal: link.at === "refused" ? link.delay : 0,
				dropped: false,
			};
		}
		case "greeted":
			return { at: "online" };
		case "refused": {
			if (link.at !== "connecting" || !Number.isFinite(event.now)) return null;
			const delay = link.refusal
				? Math.min(link.refusal * 2, MAX_REFUSAL_MS)
				: FIRST_REFUSAL_MS;
			return { at: "refused", until: event.now + delay, delay };
		}
		case "failed":
			if (link.at !== "connecting") return null;
			// A refused session reconnects only for a call, and may do so at once.
			if (link.refusal) return { at: "refused", until: 0, delay: link.refusal };
			if (link.retry)
				return { at: "waiting", delay: Math.min(link.retry * 2, MAX_RETRY_MS) };
			return link.dropped
				? { at: "waiting", delay: FIRST_RETRY_MS }
				: { at: "offline" };
		case "dropped":
			switch (link.at) {
				case "offline":
				case "online":
					return { at: "waiting", delay: FIRST_RETRY_MS };
				case "connecting":
					// The attempt fails next, and then it decides about the retry.
					return {
						at: "connecting",
						retry: link.retry,
						refusal: link.refusal,
						dropped: true,
					};
				default:
					return null;
			}
		case "close":
			return { at: "closed" };
	}
}
