import { signal } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";

export type Appearance = "system" | "light" | "dark";
export const APPEARANCES: readonly [Appearance, string][] = [
	["system", "System"],
	["light", "Light"],
	["dark", "Dark"],
];

const KEY = "pulsar.appearance";
const COLORS = {
	light: { phone: "#f4f5f8", desktop: "#f4f5f8" },
	dark: { phone: "#0e0f14", desktop: "#0e0f14" },
} as const;

function read(): Appearance {
	const v = readStorage(KEY);
	return v === "light" || v === "dark" ? v : "system";
}

export const appearance = signal<Appearance>(read());

/** The browser and status bar color of Pulsar's own theme. */
export function applyBarColor(a: Appearance = appearance.peek()) {
	for (const m of document.querySelectorAll<HTMLMetaElement>(
		'meta[name="theme-color"]',
	)) {
		const media = m.media || "";
		const layout = /min-width/.test(media) ? "desktop" : "phone";
		const scheme = a === "system" ? (/dark/.test(media) ? "dark" : "light") : a;
		m.content = COLORS[scheme][layout];
	}
}

function apply(a: Appearance) {
	const root = document.documentElement;
	if (a === "system") root.removeAttribute("data-theme");
	else root.setAttribute("data-theme", a);
	applyBarColor(a);
	document
		.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
		?.setAttribute("content", a === "system" ? "light dark" : a);
	appearance.value = a;
}

export function setAppearance(a: Appearance) {
	writeStorage(KEY, a === "system" ? null : a);
	apply(a);
}

if (typeof addEventListener === "function")
	addEventListener("storage", (e) => {
		if (e.key !== KEY && e.key !== null) return;
		apply(read());
	});
