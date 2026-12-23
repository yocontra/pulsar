export function agentAddr(idOrName: string): string {
	return idOrName.startsWith("agent:") ? idOrName : `agent:${idOrName}`;
}
