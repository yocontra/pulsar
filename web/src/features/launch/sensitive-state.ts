interface SensitiveView {
	id: string;
	/** Goes up with each change of the session. */
	version: number;
}

/** The sensitive page: the list of open sessions, or one open session. */
export type SensitiveState<V extends SensitiveView> =
	| { kind: "list"; seq: number; busy: boolean }
	| { kind: "session"; seq: number; busy: boolean; view: V };

/** `seq` is the number of the action that was the last one at the request. */
export type SensitiveEvent<V extends SensitiveView> =
	| { type: "action" }
	/** An action ended. Without a view, the page stays where it is. */
	| { type: "action-done"; seq: number; view?: V | "closed" }
	/** A background read gave a view. */
	| { type: "read"; seq: number; view: V }
	/** A background read found that the session is gone. */
	| { type: "ended"; seq: number };

/** The next state, or null when the event is too old or not allowed. */
export function nextSensitive<V extends SensitiveView>(
	state: SensitiveState<V>,
	event: SensitiveEvent<V>,
): SensitiveState<V> | null {
	if (event.type === "action")
		return { ...state, seq: state.seq + 1, busy: true };
	if (event.seq !== state.seq) return null;
	const { seq, busy } = state;
	switch (event.type) {
		case "action-done":
			if (!busy) return null;
			if (!event.view) return { ...state, busy: false };
			return event.view === "closed"
				? { kind: "list", seq, busy: false }
				: { kind: "session", seq, busy: false, view: event.view };
		case "read":
			// The read can start during an action and end after it, with an older
			// view: that would show a permission request that you answered.
			return state.kind === "session" &&
				state.view.id === event.view.id &&
				event.view.version >= state.view.version
				? { ...state, view: event.view }
				: null;
		case "ended":
			return state.kind === "session" ? { kind: "list", seq, busy } : null;
	}
}
