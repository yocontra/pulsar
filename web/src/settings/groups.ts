import { createElement } from "react";
import { lazy, PageWait } from "../lib/lazy.tsx";
import { registerSettingsSection, settingsSections } from "../lib/registry.tsx";

// Register built-in Plugins and Keybindings settings sections lazily once.
if (!settingsSections.list().some((s) => s.id === "plugins")) {
	const PluginsDesktop = lazy<{ close: () => void }>(
		() => import("./PluginsSettings.tsx"),
		PageWait,
	);
	registerSettingsSection({
		id: "plugins",
		title: "Plugins",
		desktop: ({ close }) => createElement(PluginsDesktop, { close }),
		phone: () => createElement(PluginsDesktop, { close: () => {} }),
	});
}
if (!settingsSections.list().some((s) => s.id === "keybindings")) {
	const KeybindingsDesktop = lazy<object>(
		() => import("./KeybindingsSettings.tsx"),
		PageWait,
	);
	registerSettingsSection({
		id: "keybindings",
		title: "Keybindings",
		desktop: () => createElement(KeybindingsDesktop),
		phone: () => createElement(KeybindingsDesktop),
	});
}

// Sections grouped by what the user wants to do.
// The order of the ids is the order inside the group.
const groups = [
	[
		"Preferences",
		[
			"general",
			"appearance",
			"shortcuts",
			"push",
			"x-agent-activity",
			"x-usage-limits",
			"voice",
		],
	],
	["Machines", ["machines", "x-diagnostics"]],
	["Access", ["keys", "sessions", "control"]],
	["Tools and automation", ["integrations", "x-automations"]],
] as const;

// A section that no group names (a new extension) goes to the last group.
const OTHER = groups.length - 1;

function place(id: string): [group: number, order: number] {
	for (const [i, [, keys]] of groups.entries()) {
		const order = (keys as readonly string[]).indexOf(id);
		if (order >= 0) return [i, order];
	}
	return [OTHER, Number.MAX_SAFE_INTEGER];
}

export function settingsGroups<T>(items: T[], id: (item: T) => string) {
	const placed = items.map((item) => ({ item, at: place(id(item)) }));
	return groups
		.map(([label], i) => ({
			label,
			items: placed
				.filter((p) => p.at[0] === i)
				.sort((a, b) => a.at[1] - b.at[1])
				.map((p) => p.item),
		}))
		.filter((group) => group.items.length);
}

/** The section id for a link: accepts an extension id without its `x-`. */
export function resolveSection(
	section: string | undefined,
	ids: readonly string[],
): string | null {
	if (!section) return null;
	if (ids.includes(section)) return section;
	return ids.includes(`x-${section}`) ? `x-${section}` : null;
}

// Phone sections that have pages under them: `control:profile:<id>`,
// `integrations:linear`. The desktop shows the section itself.
const NESTED = ["control", "integrations"];

/** `control:guardrail:new` → section `control`, page `guardrail:new`. */
export function splitSection(section: string | undefined): {
	base: string | undefined;
	sub?: string;
} {
	const at = section?.indexOf(":") ?? -1;
	if (!section || at < 0 || !NESTED.includes(section.slice(0, at)))
		return { base: section };
	return {
		base: section.slice(0, at),
		sub: section.slice(at + 1) || undefined,
	};
}

/** The nav bar title of a page under a section, or null for an unknown one. */
export function subPageTitle(base: string, sub: string): string | null {
	if (base === "integrations")
		return sub === "linear" ? "Linear" : sub === "jira" ? "Jira Cloud" : null;
	if (base !== "control") return null;
	const [kind, id] = sub.split(":");
	if (!id) return null;
	if (kind === "profile") return id === "new" ? "New profile" : "Profile";
	if (kind === "guardrail") return id === "new" ? "New guardrail" : "Guardrail";
	return null;
}
