/**
 * The phone's platform look: Material (Ionic `md`, Konsta `material`) on
 * Android, iOS everywhere else. `?platform=android|md|ios` in the URL forces
 * one (tests and screenshots). Read once at load: the Ionic mode can't
 * change without a reload.
 */
import { SPLIT_TOUCH_LAYOUT } from "../lib/layout.ts";
import { signal } from "../lib/signals.ts";

const wide = matchMedia(SPLIT_TOUCH_LAYOUT);
const tall = matchMedia("(min-height: 480px)");
// On a folded cold start Safari can report continuous posture while it
// exposes both screen segments. Use the segments to place the panes.
const laptop = matchMedia("(vertical-viewport-segments: 2)");
export const splitTouch = signal(
	wide.matches && tall.matches && !laptop.matches,
);
let width = window.innerWidth;
const updateSidebar = () => {
	// Android can resize the layout viewport to the keyboard. Keep an open
	// sidebar while typing at the same width. A fold or window resize
	// that changes the width still selects the layout for the new size.
	const keyboardResize =
		splitTouch.peek() &&
		width === window.innerWidth &&
		document.activeElement?.matches(
			"textarea, input:not([type]), input[type=text], input[type=search], [contenteditable=true]",
		);
	width = window.innerWidth;
	splitTouch.value =
		wide.matches && !laptop.matches && (tall.matches || !!keyboardResize);
};
window.addEventListener("resize", updateSidebar);
document.addEventListener("focusout", () => queueMicrotask(updateSidebar));
wide.addEventListener("change", updateSidebar);
tall.addEventListener("change", updateSidebar);
laptop.addEventListener("change", updateSidebar);

export type IonMode = "ios" | "md";

export function detectMode(
	search = location.search,
	ua = navigator.userAgent,
): IonMode {
	const forced = new URLSearchParams(search).get("platform");
	if (forced === "android" || forced === "md") return "md";
	if (forced === "ios") return "ios";
	return /\bAndroid\b/i.test(ua) ? "md" : "ios";
}

export const mode: IonMode = detectMode();
export const isMaterial = mode === "md";
