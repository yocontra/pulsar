import { signal } from "../base/signals.ts";
import { readStorage, writeStorage } from "../base/storage.ts";

const OPEN_KEY = "pulsar.changes.open";
const WIDTH_KEY = "pulsar.changes.width";
const MODE_KEY = "pulsar.changes.mode";
export const WIDE = 1600;
export const PANEL_MIN = 320;
export const PANEL_DEFAULT = 560;
export const PANEL_STEP = 16;

const read = readStorage;
const write = (key: string, value: string) => writeStorage(key, value);

export function panelMax(): number {
	return Math.max(PANEL_MIN, Math.round(innerWidth * 0.6));
}
export function clampPanel(w: number): number {
	return Math.min(panelMax(), Math.max(PANEL_MIN, Math.round(w)));
}

/** The conversation beside the panel never gets narrower than this. */
export const CONVERSATION_MIN = 420;
const OVERLAY_GAP = 48;

/**
 * How the panel fits a split that is `host` px wide: beside the conversation
 * when both keep their minimum width, else as a drawer over it. `max` is the
 * widest the resize handle may go. `host` 0 means "not measured yet".
 */
//@ verify
//@ requires Number.isSafeInteger(host) && host >= 0 && host <= 2147483647
//@ requires Number.isSafeInteger(wanted) && Number.isSafeInteger(limit) && limit >= PANEL_MIN
//@ ensures host > 0 && !\result.overlay ==> \result.width + CONVERSATION_MIN <= host
//@ ensures host > 0 && \result.overlay ==> \result.width <= host && \result.width > 0
//@ ensures host > 0 ==> \result.width <= \result.max
//@ ensures host > 0 ==> (\result.overlay <==> host < CONVERSATION_MIN + PANEL_MIN)
export function panelFit(
	host: number,
	wanted: number,
	limit: number,
): { overlay: boolean; width: number; max: number } {
	if (host <= 0) return { overlay: false, width: wanted, max: limit };
	const room = Math.floor(host - CONVERSATION_MIN);
	if (room < PANEL_MIN) {
		const width = Math.max(
			Math.min(PANEL_DEFAULT, host - OVERLAY_GAP),
			Math.min(host, 280),
		);
		return { overlay: true, width, max: width };
	}
	const max = Math.min(limit, room);
	return {
		overlay: false,
		width: Math.min(max, Math.max(PANEL_MIN, wanted)),
		max,
	};
}

const storedOpen = read(OPEN_KEY);
export const changesOpen = signal<boolean>(
	storedOpen === null ? innerWidth >= WIDE : storedOpen === "1",
);
export const panelWidth = signal<number>(
	clampPanel(Number(read(WIDTH_KEY)) || PANEL_DEFAULT),
);
export const changesMode = signal<"worktree" | "base">(
	read(MODE_KEY) === "base" ? "base" : "worktree",
);

export function setChangesOpen(open: boolean, save = true) {
	changesOpen.value = open;
	if (save) write(OPEN_KEY, open ? "1" : "0");
}
export function toggleChanges() {
	setChangesOpen(!changesOpen.peek());
}
export function setPanelWidth(w: number, save = true) {
	panelWidth.value = clampPanel(w);
	if (save) write(WIDTH_KEY, String(panelWidth.peek()));
}
export function setChangesMode(mode: "worktree" | "base") {
	changesMode.value = mode;
	write(MODE_KEY, mode);
}

export const SHORTCUT_LABEL = /Mac|iPhone|iPad/.test(
	navigator.platform || navigator.userAgent,
)
	? "⌘\\"
	: "Ctrl+\\";
export function isToggleKey(e: KeyboardEvent): boolean {
	return (e.metaKey || e.ctrlKey) && !e.altKey && e.code === "Backslash";
}

type Press = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">;
/** The files to move for a key. Cmd+[ and Ctrl+[ belong to the browser. */
export function stepKey(e: Press): 1 | -1 | 0 {
	// AltGr reports Ctrl and Alt, and types a bracket on many keyboards.
	if (e.metaKey || (e.ctrlKey && !e.altKey)) return 0;
	return e.key === "]" ? 1 : e.key === "[" ? -1 : 0;
}
