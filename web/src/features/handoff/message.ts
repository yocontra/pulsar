import { redactSecrets } from "../../../../src/search/redact.ts";
import { handoffInstructions } from "../../../../src/service/inspect.ts";
import type { HandoffSource } from "./model.ts";

export function handoffMessage(
	source: HandoffSource,
	extra: { quote?: string; outstanding?: string } = {},
) {
	const text = handoffInstructions({
		id: source.address || source.id,
		name: source.name,
		harness: source.harness,
		machine: source.machine || "this machine",
		cwd: source.cwd,
		state: source.state ?? "unknown",
	});
	const parts = [text];
	if (extra.outstanding)
		parts.push(
			`It is waiting for an answer: ${redactSecrets(extra.outstanding).slice(0, 600)}`,
		);
	if (extra.quote)
		parts.push(`Selected historical diff quote:\n\n${extra.quote}`);
	return parts.join("\n\n");
}
