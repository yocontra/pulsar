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

//@ verify
const attempt = (retry: number, refusal: number): SessionLink => ({
	at: "connecting",
	retry,
	refusal,
	dropped: false,
});

//@ verify
function onConnect(link: SessionLink, now: number): SessionLink | null {
	switch (link.at) {
		case "offline":
		// The socket can be dead before its close event arrives.
		case "online":
			return attempt(0, 0);
		case "waiting":
			return attempt(link.delay, 0);
		case "refused":
			return now >= link.until ? attempt(0, link.delay) : null;
		case "connecting":
		case "closed":
			return null;
	}
}

//@ verify
function onRefused(link: SessionLink, now: number): SessionLink | null {
	if (link.at !== "connecting") return null;
	const delay = link.refusal
		? Math.min(link.refusal * 2, MAX_REFUSAL_MS)
		: FIRST_REFUSAL_MS;
	return { at: "refused", until: now + delay, delay };
}

//@ verify
function onFailed(link: SessionLink): SessionLink | null {
	if (link.at !== "connecting") return null;
	// A refused session reconnects only for a call, and may do so at once.
	if (link.refusal) return { at: "refused", until: 0, delay: link.refusal };
	if (link.retry)
		return { at: "waiting", delay: Math.min(link.retry * 2, MAX_RETRY_MS) };
	return link.dropped
		? { at: "waiting", delay: FIRST_RETRY_MS }
		: { at: "offline" };
}

//@ verify
function onDropped(link: SessionLink): SessionLink | null {
	switch (link.at) {
		case "offline":
		case "online":
			return { at: "waiting", delay: FIRST_RETRY_MS };
		case "connecting":
			// The attempt fails next, and then it decides about the retry.
			return { ...link, dropped: true };
		case "waiting":
		case "refused":
		case "closed":
			return null;
	}
}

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
	switch (event.type) {
		case "connect":
			return onConnect(link, event.now);
		case "greeted":
			return link.at === "closed" ? null : { at: "online" };
		case "refused":
			return onRefused(link, event.now);
		case "failed":
			return onFailed(link);
		case "dropped":
			return onDropped(link);
		case "close":
			return link.at === "closed" ? null : { at: "closed" };
	}
}
