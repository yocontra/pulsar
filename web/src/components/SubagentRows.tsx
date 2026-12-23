import type { SubagentRow } from "../api/types.ts";
import { fullDate } from "../lib/format.ts";
import { STATE_WORD, subagentStateText } from "../lib/subagents.ts";

export { STATE_WORD, subagentStateText };

export function SubagentStateWord({
	sub,
	now,
}: {
	sub: SubagentRow;
	now?: number;
}) {
	return (
		<span
			className={`d-sub-state s-${sub.needsYou ? "needs-you" : sub.state}`}
			title={
				sub.state === "running"
					? undefined
					: fullDate(sub.finishedAt ?? sub.updatedAt)
			}
		>
			{subagentStateText(sub, now)}
		</span>
	);
}

export function kindWord(s: SubagentRow) {
	switch (s.kind) {
		case "teammate":
			return "Teammate";
		case "thread":
			return "Spawned thread";
		case "session":
			return "Child session";
		default:
			return "Task";
	}
}
