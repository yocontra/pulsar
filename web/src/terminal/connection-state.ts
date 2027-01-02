export type TerminalState =
	/** The daemon opens the terminal, and its screen is not here yet. */
	| { kind: "connecting" }
	| { kind: "live" }
	| { kind: "exited"; code: number }
	| { kind: "error"; text: string };

export type TerminalEvent =
	/** The user opens a terminal, or opens it again. */
	| { type: "open" }
	/** The stream sent the first screen. */
	| { type: "ready" }
	/** The process of the terminal ended. */
	| { type: "exit"; code: number }
	/** The open request, the stream or the input failed. */
	| { type: "fail"; text: string };

/** The next state of the terminal, or null when the event is not allowed. */
//@ verify
//@ ensures \result !== null && \result.kind === "live" ==> state.kind === "connecting" && event.type === "ready"
//@ ensures (state.kind === "exited" || state.kind === "error") && event.type !== "open" ==> \result === null
//@ ensures event.type === "open" ==> \result !== null && \result.kind === "connecting"
//@ ensures \result !== null && \result.kind === "exited" ==> event.type === "exit" && (\result.code === event.code || (Number.isNaN(\result.code) && Number.isNaN(event.code)))
export function terminalTransition(
	state: TerminalState,
	event: TerminalEvent,
): TerminalState | null {
	switch (event.type) {
		case "open":
			return { kind: "connecting" };
		case "ready":
			return state.kind === "connecting" ? { kind: "live" } : null;
		case "exit":
			return isOpen(state) ? { kind: "exited", code: event.code } : null;
		case "fail":
			return isOpen(state) ? { kind: "error", text: event.text } : null;
	}
}

/** After an exit or an error, the end of the stream says nothing new. */
//@ verify
//@ ensures \result <==> (state.kind === "connecting" || state.kind === "live")
function isOpen(state: TerminalState): boolean {
	return state.kind === "connecting" || state.kind === "live";
}
