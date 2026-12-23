import { agentAddr } from "./agent-addr.ts";
import {
	cutMiddle,
	INSPECT_LIMITS,
	type InspectTarget,
} from "./inspect-views.ts";

export function handoffInstructions(t: InspectTarget, note?: string): string {
	const addr = agentAddr(t.id);
	const text = `Take over the work of ${t.name} (${t.harness} on ${t.machine}${t.cwd ? `, folder ${t.cwd}` : ""}, agent id ${addr}). Call the Pulsar tool inspect_agent with target "${addr}" and view "brief", then continue the task. Get the full transcript and diff with view "files" (or search/offset) only when you need them.`;
	const extra = note?.trim() ? `\n\nNote: ${note.trim()}` : "";
	return cutMiddle(`${text}${extra}`, INSPECT_LIMITS.instructions);
}
