import { signal } from "./signals.ts";

export type ShortcutActionId =
	| "palette"
	| "broadcast"
	| "newAgent"
	| "stopTurn"
	| "nextWaiting"
	| "focusFilter"
	| "toggleTerminal"
	| "cycleRegion"
	| "help";

export interface ShortcutMeta {
	id: ShortcutActionId;
	label: string;
	group: "Anywhere" | "Sidebar" | "Agent & Panes";
	defaultKeys: string[];
	/** Whether this binding can fire while typing inside an input/textarea. */
	allowWhileTyping?: boolean;
}

export const KEYBINDINGS_KEY = "pulsar.keybindings.v1";

export const SHORTCUTS: ShortcutMeta[] = [
	{
		id: "palette",
		label: "Search or ask",
		group: "Anywhere",
		defaultKeys: ["mod", "K"],
		allowWhileTyping: true,
	},
	{
		id: "broadcast",
		label: "Broadcast",
		group: "Anywhere",
		defaultKeys: ["mod", "shift", "B"],
		allowWhileTyping: true,
	},
	{
		id: "newAgent",
		label: "New agent",
		group: "Anywhere",
		defaultKeys: ["mod", "alt", "N"],
		allowWhileTyping: true,
	},
	{
		id: "nextWaiting",
		label: "Next agent waiting on you",
		group: "Anywhere",
		defaultKeys: ["N"],
	},
	{
		id: "cycleRegion",
		label: "Cycle focus between sidebar and panes",
		group: "Agent & Panes",
		defaultKeys: ["F6"],
		allowWhileTyping: true,
	},
	{
		id: "toggleTerminal",
		label: "Toggle docked terminal",
		group: "Agent & Panes",
		defaultKeys: ["mod", "J"],
		allowWhileTyping: true,
	},
	{
		id: "stopTurn",
		label: "Stop the current turn",
		group: "Agent & Panes",
		defaultKeys: ["mod", "."],
		allowWhileTyping: true,
	},
	{
		id: "focusFilter",
		label: "Filter sidebar",
		group: "Sidebar",
		defaultKeys: ["/"],
	},
	{
		id: "help",
		label: "Keyboard shortcuts",
		group: "Anywhere",
		defaultKeys: ["?"],
	},
];

const BY_ID = new Map(SHORTCUTS.map((s) => [s.id, s]));

export type KeybindingMap = Partial<Record<ShortcutActionId, string[]>>;

const MODIFIER_KEYS = new Set([
	"Meta",
	"Control",
	"Shift",
	"Alt",
	"AltGraph",
	"CapsLock",
]);

function normalizeKeyToken(raw: string): string {
	const low = raw.toLowerCase();
	if (low === "mod" || low === "cmd" || low === "meta") return "mod";
	if (low === "ctrl" || low === "control") return "ctrl";
	if (low === "alt" || low === "option") return "alt";
	if (low === "shift") return "shift";
	if (low === "esc" || low === "escape") return "esc";
	if (low === "return" || low === "enter") return "enter";
	if (low === " ") return "space";
	if (/^f([1-9]|1[0-2])$/.test(low)) return low.toUpperCase();
	if (raw.length === 1 && /[a-z]/i.test(raw)) return raw.toUpperCase();
	return raw;
}

export function normalizeCombo(keys: string[]): string[] {
	const mods = new Set<string>();
	let primary = "";
	for (const k of keys) {
		const norm = normalizeKeyToken(k);
		if (!norm) continue;
		if (
			norm === "mod" ||
			norm === "ctrl" ||
			norm === "alt" ||
			norm === "shift"
		) {
			mods.add(norm);
		} else {
			primary = norm;
		}
	}
	if (!primary) return [];
	const order = ["mod", "ctrl", "alt", "shift"].filter((m) => mods.has(m));
	return [...order, primary];
}

export function serializeCombo(keys: string[]): string {
	return normalizeCombo(keys).join("+");
}

function loadCustom(): KeybindingMap {
	try {
		const raw = globalThis.localStorage?.getItem(KEYBINDINGS_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const out: KeybindingMap = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (!BY_ID.has(k as ShortcutActionId)) continue;
			if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
				out[k as ShortcutActionId] = v.length === 0 ? [] : normalizeCombo(v);
			}
		}
		return out;
	} catch {
		return {};
	}
}

function persistCustom(next: KeybindingMap) {
	try {
		if (Object.keys(next).length === 0) {
			globalThis.localStorage?.removeItem(KEYBINDINGS_KEY);
		} else {
			globalThis.localStorage?.setItem(KEYBINDINGS_KEY, JSON.stringify(next));
		}
	} catch {}
}

export const customKeybindings = signal<KeybindingMap>(loadCustom());

export function bindingFor(id: ShortcutActionId): string[] {
	const custom = customKeybindings.value[id];
	if (custom !== undefined) return custom;
	return BY_ID.get(id)?.defaultKeys ?? [];
}

export function isCustomBinding(id: ShortcutActionId): boolean {
	return customKeybindings.value[id] !== undefined;
}

export function hasCustomBindings(): boolean {
	return Object.keys(customKeybindings.value).length > 0;
}

export function setBinding(id: ShortcutActionId, keys: string[]): void {
	const norm = normalizeCombo(keys);
	if (norm.length === 0) return;
	const serialized = norm.join("+");
	const defSerialized = serializeCombo(BY_ID.get(id)?.defaultKeys ?? []);
	const next: KeybindingMap = { ...customKeybindings.peek() };
	if (serialized === defSerialized) {
		delete next[id];
	} else {
		next[id] = norm;
	}
	// Clear any conflicting duplicate binding on another action.
	for (const other of SHORTCUTS) {
		if (other.id === id) continue;
		const otherKeys = next[other.id] ?? other.defaultKeys;
		if (serializeCombo(otherKeys) === serialized) {
			next[other.id] = [];
		}
	}
	customKeybindings.value = next;
	persistCustom(next);
}

export function resetBinding(id: ShortcutActionId): void {
	const cur = customKeybindings.peek();
	if (cur[id] === undefined) return;
	const next = { ...cur };
	delete next[id];
	customKeybindings.value = next;
	persistCustom(next);
}

export function resetAllBindings(): void {
	customKeybindings.value = {};
	persistCustom({});
}

export interface KeyEventLike {
	key: string;
	code?: string;
	metaKey?: boolean;
	ctrlKey?: boolean;
	altKey?: boolean;
	shiftKey?: boolean;
}

function eventPrimaryKey(e: KeyEventLike): string | null {
	if (!e.key || MODIFIER_KEYS.has(e.key)) return null;
	// Option+letter on macOS produces symbols (e.g. Option+N -> "˜"); read physical code.
	if (e.altKey && e.code) {
		const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
		if (letter) return letter;
		const digit = /^Digit([0-9])$/.exec(e.code)?.[1];
		if (digit) return digit;
	}
	return normalizeKeyToken(e.key);
}

export function eventToBinding(e: KeyEventLike): string[] | null {
	const primary = eventPrimaryKey(e);
	if (!primary) return null;
	const keys: string[] = [];
	if (e.metaKey || e.ctrlKey) keys.push("mod");
	if (e.altKey) keys.push("alt");
	// Avoid adding "shift" to shifted symbol glyphs like "?" when no other modifier is pressed.
	const shiftedSymbolOnly =
		!e.metaKey &&
		!e.ctrlKey &&
		!e.altKey &&
		primary.length === 1 &&
		!/[A-Z0-9]/i.test(primary);
	if (e.shiftKey && !shiftedSymbolOnly) keys.push("shift");
	keys.push(primary);
	const norm = normalizeCombo(keys);
	return norm.length ? norm : null;
}

export function matchesBinding(e: KeyEventLike, binding: string[]): boolean {
	const norm = normalizeCombo(binding);
	if (norm.length === 0) return false;
	const needMod = norm.includes("mod");
	const needAlt = norm.includes("alt");
	const needShift = norm.includes("shift");
	const primary = norm[norm.length - 1]!;

	const hasMod = Boolean(e.metaKey || e.ctrlKey);
	const hasAlt = Boolean(e.altKey);
	const hasShift = Boolean(e.shiftKey);

	if (hasMod !== needMod || hasAlt !== needAlt) return false;

	const allowImplicitShift =
		!needMod &&
		!needAlt &&
		!needShift &&
		primary.length === 1 &&
		!/[A-Z0-9]/i.test(primary);
	if (!allowImplicitShift && hasShift !== needShift) return false;

	const actual = eventPrimaryKey(e);
	if (!actual) return false;
	return actual.toLowerCase() === primary.toLowerCase();
}
