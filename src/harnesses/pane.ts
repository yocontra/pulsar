import { isPane, paneOfPid, type TmuxOptions } from "../tmux.ts";
import type { Agent } from "../types.ts";

export async function paneOf(
	agent: Agent,
	opts: TmuxOptions = {},
): Promise<string | null> {
	if (agent.meta.sessionFrom === "native-resume") return null;
	if (isPane(agent.meta.tmux)) return agent.meta.tmux;
	const { driverFor } = await import("./index.ts");
	const pane = await driverFor(agent.harness)?.tmuxPane?.(agent);
	if (isPane(pane)) return pane;
	if (!agent.pid) return null;
	const { processSnapshot } = await import("../processes.ts");
	const table = await processSnapshot(2000, "user");
	return paneOfPid(agent.pid, (p) => table.get(p)?.ppid, opts);
}
