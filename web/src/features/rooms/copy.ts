import { plural } from "../../lib/format.ts";

/** "Every 2 minutes", not "Every 120s". */
export function everyText(sec: number): string {
	for (const [size, unit] of [
		[86400, "day"],
		[3600, "hour"],
		[60, "minute"],
	] as const)
		if (sec >= size && sec % size === 0)
			return sec === size
				? `Every ${unit}`
				: `Every ${plural(sec / size, unit)}`;
	return `Every ${plural(sec, "second")}`;
}

/** A schedule target in plain words. The address itself stays out of view. */
export function targetText(
	target: string,
	names: {
		agents: Map<string, string>;
		groups: Map<string, string>;
		lists?: Map<string, string>;
	},
): string {
	const cut = target.indexOf(":");
	const kind = cut < 0 ? "" : target.slice(0, cut);
	const rest = target.slice(cut + 1);
	if (kind === "agent") {
		const name = names.agents.get(rest);
		return name ? `Agent ${name}` : "An agent";
	}
	if (kind === "room") {
		const title = names.groups.get(rest);
		return title ? `Group ${title}` : "A group";
	}
	if (kind === "workflow") return `Workflow ${rest}`;
	if (kind === "lane") {
		const title = names.lists?.get(rest);
		return title ? `Task list ${title}` : "A task list";
	}
	if (kind === "select") return "Agents that match a filter";
	return "An agent";
}
