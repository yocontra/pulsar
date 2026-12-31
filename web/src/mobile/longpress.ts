import { useEffect, useRef } from "react";
import { nextPress, type PressEvent, type PressState } from "./press-state.ts";

export function useLongPress(
	open: (target: EventTarget) => void,
	{ ms = 450, slop = 10 }: { ms?: number; slop?: number } = {},
) {
	const state = useRef<PressState>({ kind: "idle" });
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const on = (event: PressEvent, target: EventTarget) => {
		const step = nextPress(state.current, event);
		state.current = step.state;
		if (step.state.kind !== "pressing") clearTimeout(timer.current);
		if (step.effect === "open") open(target);
		return step.effect;
	};
	const end = (e: React.TouchEvent) => void on({ type: "end" }, e.target);
	return {
		onTouchStart(e: React.TouchEvent) {
			const p = e.touches[0];
			if (!p) return;
			const { target, touches } = e;
			clearTimeout(timer.current);
			timer.current = setTimeout(() => on({ type: "timer" }, target), ms);
			const fingers = touches.length;
			on({ type: "start", x: p.clientX, y: p.clientY, fingers }, target);
		},
		onTouchMove(e: React.TouchEvent) {
			const p = e.touches[0];
			if (p) on({ type: "move", x: p.clientX, y: p.clientY, slop }, e.target);
		},
		onTouchEnd: end,
		onTouchCancel: end,
		onContextMenu(e: React.MouseEvent) {
			e.preventDefault();
			on({ type: "contextmenu" }, e.target);
		},
		onClickCapture(e: React.MouseEvent) {
			if (on({ type: "click" }, e.target) !== "swallow-click") return;
			e.preventDefault();
			e.stopPropagation();
		},
	};
}
