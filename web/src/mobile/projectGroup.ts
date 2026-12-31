import type { AgentRow } from "../api/types.ts";

/**
 * The agents that the count of a project group opens. No selector term means
 * "no project", so that group ("General") names its agents one by one.
 */
export const groupSelector = (project: string, agents: AgentRow[]) =>
	project ? `project=${project}` : `id=${agents.map((a) => a.id).join("|")}`;
