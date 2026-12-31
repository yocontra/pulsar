/** One finger on a row that opens a menu when it stays there. */
export type PressState =
	| { kind: "idle" }
	| { kind: "pressing"; x: number; y: number }
	/** The menu is open. The click that follows must not open the row. */
	| { kind: "fired" };

export type PressEvent =
	| { type: "start"; x: number; y: number }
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

export function nextPress(state: PressState, event: PressEvent): PressStep {
	switch (event.type) {
		case "start":
			return { state: { kind: "pressing", x: event.x, y: event.y } };
		case "move":
			return state.kind === "pressing" &&
				(Math.abs(event.x - state.x) > event.slop ||
					Math.abs(event.y - state.y) > event.slop)
				? { state: IDLE }
				: { state };
		case "end":
			return { state: state.kind === "pressing" ? IDLE : state };
		case "timer":
			return state.kind === "pressing"
				? { state: FIRED, effect: "open" }
				: { state };
		case "contextmenu":
			return {
				state: state.kind === "pressing" ? IDLE : state,
				effect: "open",
			};
		case "click":
			return state.kind === "fired"
				? { state: IDLE, effect: "swallow-click" }
				: { state };
	}
}
