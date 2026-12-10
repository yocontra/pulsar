import type React from "react";
import { useRef } from "react";

interface UsePointerResizeOptions {
	orientation: "horizontal" | "vertical";
	value: number;
	min: number;
	max: number;
	step: number;
	invert?: boolean;
	clamp?: (v: number) => number;
	onChange: (next: number, commit: boolean) => void;
	onReset: () => void;
}

/** Shared pointer-drag + keyboard resize props for separator handles. */
export function usePointerResize({
	orientation,
	value,
	min,
	max,
	step,
	invert = false,
	clamp,
	onChange,
	onReset,
}: UsePointerResizeOptions) {
	const drag = useRef<{
		pos: number;
		start: number;
		frame: number;
		next: number;
	} | null>(null);
	const vertical = orientation === "vertical";
	const bodyClass = vertical ? "d-resizing" : "d-resizing-row";
	const bound = (v: number) => (clamp ? clamp(v) : v);

	const end = (e: React.PointerEvent<HTMLDivElement>) => {
		const d = drag.current;
		if (!d) return;
		cancelAnimationFrame(d.frame);
		drag.current = null;
		document.documentElement.classList.remove(bodyClass);
		if (e.currentTarget.hasPointerCapture(e.pointerId))
			e.currentTarget.releasePointerCapture(e.pointerId);
		onChange(d.next, true);
	};

	return {
		"aria-orientation": orientation,
		"aria-valuemin": min,
		"aria-valuemax": max,
		"aria-valuenow": value,
		tabIndex: 0,
		onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
			if (e.button !== 0) return;
			e.preventDefault();
			e.currentTarget.setPointerCapture(e.pointerId);
			drag.current = {
				pos: vertical ? e.clientX : e.clientY,
				start: value,
				frame: 0,
				next: value,
			};
			document.documentElement.classList.add(bodyClass);
		},
		onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
			const d = drag.current;
			if (!d) return;
			const delta = (vertical ? e.clientX : e.clientY) - d.pos;
			d.next = bound(d.start + (invert ? -delta : delta));
			cancelAnimationFrame(d.frame);
			d.frame = requestAnimationFrame(() => onChange(d.next, false));
		},
		onPointerUp: end,
		onPointerCancel: end,
		onDoubleClick: onReset,
		onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
			const dec = vertical ? "ArrowLeft" : "ArrowDown";
			const inc = vertical ? "ArrowRight" : "ArrowUp";
			const dir = invert ? -1 : 1;
			const next =
				e.key === dec
					? value - step * dir
					: e.key === inc
						? value + step * dir
						: e.key === "Home"
							? invert
								? max
								: min
							: e.key === "End"
								? invert
									? min
									: max
								: null;
			if (next === null) return;
			e.preventDefault();
			onChange(bound(next), true);
		},
	};
}
