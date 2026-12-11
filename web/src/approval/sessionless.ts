export const sessionless = (agentId: string) =>
	agentId === "cli:operator" || agentId.endsWith("/cli:operator");
