/** One finger on a row that opens a menu when it stays there. */
export type PressState =
	| { kind: "idle" }
	| { kind: "pressing"; x: number; y: number }
	/** The menu is open, and the finger is still down. */
	| { kind: "fired" }
	/** The finger left. The click that follows must not open the row. */
	| { kind: "released" };

export type PressEvent =
	| { type: "start"; x: number; y: number; fingers: number }
	/** `slop` is how far the finger can move and still press. */
	| { type: "move"; x: number; y: number; slop: number }
	/** The finger left, or the system took the touch away. */
	| { type: "end" }
	| { type: "timer" }
	/** The browser asks for a menu: a right click, or its own long press. */
	| { type: "contextmenu" }
	| { type: "click" };

export interface PressStep {
	state: PressState;
	effect?: "open" | "swallow-click";
}

const IDLE: PressState = { kind: "idle" };
const FIRED: PressState = { kind: "fired" };
const RELEASED: PressState = { kind: "released" };

//@ verify
//@ ensures \result.effect === "swallow-click" ==> event.type === "click" && (state.kind === "fired" || state.kind === "released")
//@ ensures event.type === "timer" && state.kind !== "pressing" ==> \result.effect === undefined
//@ ensures state.kind === "fired" ==> \result.effect !== "open"
//@ ensures event.type === "end" && state.kind === "fired" ==> \result.state.kind === "released"
//@ ensures event.type === "click" ==> \result.state.kind !== "fired" && \result.state.kind !== "released"
//@ ensures \result.state.kind === "fired" && state.kind !== "fired" ==> \result.effect === "open"
export function nextPress(state: PressState, event: PressEvent): PressStep {
	const stopped = state.kind === "pressing" ? IDLE : state;
	switch (event.type) {
		case "start":
			// Two fingers scroll or zoom.
			return event.fingers > 1
				? { state: stopped }
				: { state: { kind: "pressing", x: event.x, y: event.y } };
		case "move":
			return state.kind === "pressing" &&
				(Math.abs(event.x - state.x) > event.slop ||
					Math.abs(event.y - state.y) > event.slop)
				? { state: IDLE }
				: { state };
		case "end":
			return { state: state.kind === "fired" ? RELEASED : stopped };
		case "timer":
			return state.kind === "pressing"
				? { state: FIRED, effect: "open" }
				: { state };
		case "contextmenu":
			// Android sends this too for the long press that opened the menu.
			if (state.kind === "fired") return { state };
			return {
				state: state.kind === "pressing" ? FIRED : state,
				effect: "open",
			};
		case "click":
			return state.kind === "fired" || state.kind === "released"
				? { state: IDLE, effect: "swallow-click" }
				: { state };
	}
}
