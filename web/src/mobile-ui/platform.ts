import { signal } from "../base/signals.ts";
import { SPLIT_TOUCH_LAYOUT } from "../lib/layout.ts";

const wide = matchMedia(SPLIT_TOUCH_LAYOUT);
const tall = matchMedia("(min-height: 480px)");
const laptop = matchMedia("(vertical-viewport-segments: 2)");
export const splitTouch = signal(
	wide.matches && tall.matches && !laptop.matches,
);
let width = window.innerWidth;
const updateSidebar = () => {
	// With the same width, only the keyboard makes the window short; a fold or a
	// rotation changes the width too. The keyboard still covers the page for a
	// moment after the field loses focus, so focus does not tell. A switch to the
	// narrow layout here would rebuild the sidebar and move the conversation.
	const keyboard = splitTouch.peek() && width === window.innerWidth;
	width = window.innerWidth;
	splitTouch.value =
		wide.matches && !laptop.matches && (tall.matches || keyboard);
};
window.addEventListener("resize", updateSidebar);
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
