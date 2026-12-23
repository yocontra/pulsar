import { signal } from "../base/signals.ts";
import { readStorage, removeStorage, writeStorage } from "../base/storage.ts";

const KEY = "pulsar.sideWidth";
export const SIDE_DEFAULT = 296;
export const SIDE_MIN = 220;
const SIDE_MAX = 480;
export const SIDE_STEP = 16;

export function sideMax(): number {
	return Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(innerWidth * 0.4)));
}

export function clampSide(w: number): number {
	return Math.min(sideMax(), Math.max(SIDE_MIN, Math.round(w)));
}

function stored(): number | null {
	const w = Number(readStorage(KEY));
	return w > 0 ? w : null;
}

let chosen = stored();
export const sideWidth = signal(clampSide(chosen ?? SIDE_DEFAULT));

function apply(w: number) {
	document.documentElement.style.setProperty("--d-side-w", `${w}px`);
	sideWidth.value = w;
}

export function setSideWidth(w: number, save = true) {
	const c = clampSide(w);
	apply(c);
	if (!save) return;
	chosen = c;
	writeStorage(KEY, String(c));
}

export function resetSideWidth() {
	chosen = null;
	removeStorage(KEY);
	document.documentElement.style.removeProperty("--d-side-w");
	sideWidth.value = clampSide(SIDE_DEFAULT);
}

if (typeof addEventListener === "function")
	addEventListener("resize", () => {
		if (chosen === null) return;
		const c = clampSide(chosen);
		if (c !== sideWidth.peek()) apply(c);
	});
