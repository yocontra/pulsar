// A sensitive permission card arrives as one string: the tool's title, a
// space, then the JSON of the exact arguments. Split it so the arguments can
// be shown as approval details.
export interface CardParts {
	tool: string;
	input: Record<string, unknown> | null;
	/** Arguments that did not parse (the daemon cuts long titles). */
	raw: string;
}

export function splitCard(title: string): CardParts {
	let cut = -1;
	for (let i = title.indexOf(" "); i !== -1; i = title.indexOf(" ", i + 1)) {
		const next = title[i + 1];
		if (next !== "{" && next !== "[" && next !== '"') continue;
		if (cut === -1) cut = i;
		try {
			const value: unknown = JSON.parse(title.slice(i + 1));
			const tool = title.slice(0, i).trim() || "Tool request";
			if (value && typeof value === "object" && !Array.isArray(value)) {
				const input = value as Record<string, unknown>;
				return {
					tool,
					input: Object.keys(input).length ? input : null,
					raw: "",
				};
			}
			return { tool, input: { input: value }, raw: "" };
		} catch {}
	}
	if (cut === -1) return { tool: title.trim(), input: null, raw: "" };
	return {
		tool: title.slice(0, cut).trim() || "Tool request",
		input: null,
		raw: title.slice(cut + 1),
	};
}

export function roleName(role: string, agent: string): string {
	if (role === "user") return "You";
	if (role === "assistant" || role === "agent") return agent;
	if (role === "tool") return "Tool";
	return "Note";
}
