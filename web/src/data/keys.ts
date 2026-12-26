import type {
	AgentSort,
	ChangesMode,
	FacetKey,
	TreeGroup,
	TreeSort,
} from "../api/types.ts";

export const keys = {
	hello: () => ["hello"] as const,
	tree: (group: TreeGroup, filter: string, sort: TreeSort) =>
		["tree", group, filter, sort] as const,
	children: (nodeId: string, filter: string, sort: TreeSort) =>
		["children", nodeId, filter, sort] as const,
	agents: (selector: string, sort: AgentSort, limit: number) =>
		["agents", selector, sort, limit] as const,
	count: (selector: string) => ["count", selector] as const,
	agent: (id: string) => ["agent", id] as const,
	subagents: (agentId: string) => ["subagents", agentId] as const,
	subagent: (id: string) => ["subagent", id] as const,
	attention: () => ["attention"] as const,
	approvals: () => ["approvals"] as const,
	approval: (requestId: string) => ["approval", requestId] as const,
	recent: () => ["recent"] as const,
	tasks: () => ["tasks"] as const,
	facets: (selector: string, facet: FacetKey, q: string, top: number) =>
		["facets", selector, facet, q, top] as const,
	search: (q: string) => ["search", q] as const,
	receipts: (messageId: string) => ["receipts", messageId] as const,
	queue: (agentId: string) => ["queue", agentId] as const,
	transcript: (agentId: string) => ["transcript", agentId] as const,
	changes: (agentId: string, mode: ChangesMode) =>
		["changes", agentId, mode] as const,
	changesPeek: (agentId: string) => ["changesPeek", agentId] as const,
	changeFile: (agentId: string, mode: ChangesMode, path: string, key: string) =>
		["changeFile", agentId, mode, path, key] as const,
	sessions: () => ["sessions"] as const,
	passkeys: () => ["passkeys"] as const,
	pushKey: () => ["pushKey"] as const,
};
