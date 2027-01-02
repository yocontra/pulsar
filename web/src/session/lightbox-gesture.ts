export type View = { scale: number; x: number; y: number };

export const MIN = 1;
export const MAX = 6;
//@ verify
//@ type v real
//@ type lo real
//@ type hi real
//@ type \result real
//@ ensures lo <= hi ==> lo <= \result && \result <= hi
//@ ensures lo <= v && v <= hi ==> \result === v
export const clamp = (v: number, lo: number, hi: number) =>
	Number.isNaN(v) ? lo : Math.min(hi, Math.max(lo, v));

type Finger = { id: number; x: number; y: number };

export type Gesture =
	| { kind: "none" }
	/** One finger: a tap, a swipe to another image, or a pan. */
	| {
			kind: "one";
			finger: Finger;
			/** Where the finger and the image were at the start. */
			start: { x: number; y: number };
			view: View;
			moved: boolean;
			/** The rest of a pinch: it does not swipe or close. */
			pinched: boolean;
	  }
	| {
			kind: "pinch";
			fingers: [Finger, Finger];
			distance: number;
			scale: number;
			moved: boolean;
	  };

export type GestureEvent =
	| { type: "down"; finger: Finger; view: View }
	| { type: "move"; finger: Finger }
	/** `beside` is true when the finger leaves next to the image. */
	| { type: "up"; finger: Finger; view: View; beside: boolean }
	/** The system took the touch away. */
	| { type: "cancel" };

export type GestureEffect =
	| { type: "pan"; view: View }
	| { type: "zoom"; scale: number }
	| { type: "close" }
	| { type: "swipe"; by: 1 | -1 }
	| { type: "tap" };

interface Step {
	gesture: Gesture;
	effect?: GestureEffect;
}

const NONE: Gesture = { kind: "none" };
const spread = (a: Finger, b: Finger) => Math.hypot(a.x - b.x, a.y - b.y) || 1;

/** The next step, or null when the finger is not part of the gesture. */
export function nextGesture(g: Gesture, event: GestureEvent): Step | null {
	switch (event.type) {
		case "down": {
			const { finger, view } = event;
			// Two fingers make the gesture: more fingers change nothing.
			if (g.kind === "pinch") return null;
			if (g.kind === "one" && g.finger.id !== finger.id)
				return {
					gesture: {
						kind: "pinch",
						fingers: [g.finger, finger],
						distance: spread(g.finger, finger),
						scale: view.scale,
						moved: false,
					},
				};
			return {
				gesture: {
					kind: "one",
					finger,
					start: finger,
					view,
					moved: false,
					pinched: false,
				},
			};
		}
		case "move": {
			const { finger } = event;
			if (g.kind === "one" && g.finger.id === finger.id) {
				const x = finger.x - g.start.x;
				const y = finger.y - g.start.y;
				const moved = g.moved || Math.abs(x) + Math.abs(y) > 4;
				const { scale } = g.view;
				return {
					gesture: { ...g, finger, moved },
					...(scale > 1 && {
						effect: {
							type: "pan",
							view: { scale, x: g.view.x + x, y: g.view.y + y },
						},
					}),
				};
			}
			if (g.kind !== "pinch") return null;
			const [a, b] = g.fingers;
			if (a.id !== finger.id && b.id !== finger.id) return null;
			const fingers: [Finger, Finger] =
				a.id === finger.id ? [finger, b] : [a, finger];
			const scale = (g.scale * spread(...fingers)) / g.distance;
			return {
				gesture: { ...g, fingers, moved: true },
				effect: { type: "zoom", scale: clamp(scale, MIN, MAX) },
			};
		}
		case "up": {
			const { finger, view } = event;
			if (g.kind === "pinch") {
				const [a, b] = g.fingers;
				if (a.id !== finger.id && b.id !== finger.id) return null;
				// One finger stays: it pans from the zoom that the pinch reached.
				const rest = a.id === finger.id ? b : a;
				return {
					gesture: {
						kind: "one",
						finger: rest,
						start: rest,
						view,
						moved: g.moved,
						pinched: true,
					},
				};
			}
			if (g.kind !== "one" || g.finger.id !== finger.id) return null;
			const x = finger.x - g.start.x;
			if (!g.moved && !g.pinched && event.beside)
				return { gesture: NONE, effect: { type: "close" } };
			if (g.view.scale === 1 && !g.pinched && Math.abs(x) > 60)
				return { gesture: NONE, effect: { type: "swipe", by: x < 0 ? 1 : -1 } };
			return g.moved
				? { gesture: NONE }
				: { gesture: NONE, effect: { type: "tap" } };
		}
		case "cancel":
			return { gesture: NONE };
	}
}
