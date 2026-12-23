// Sections grouped by what the user wants to do (docs/plans/consolidation.md).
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
	["Integrations", ["integrations"]],
	["Automations", ["x-automations"]],
] as const;

// A section that no group names (a new extension) goes to Integrations.
const OTHER = groups.findIndex(([label]) => label === "Integrations");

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
