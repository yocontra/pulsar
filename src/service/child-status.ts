import { ompRootId } from "../harnesses/omp-child-id.ts";
import type { Agent, AgentStatus } from "../types.ts";
import { SUB_MARK } from "./pool.ts";

export interface ChildStatus {
	key: string;
	ompRootId?: string;
	name: string;
	status: AgentStatus;
	needsYou?: boolean;
}

export function observedAgent(parent: Agent, child: ChildStatus): Agent {
	const root = parent.harness === "omp" ? ompRootId(child.ompRootId) : null;
	const localId =
		(root ?? parent.meta.localId ?? parent.id) + SUB_MARK + child.key;
	return {
		...parent,
		id: parent.meta.machineId ? `${parent.meta.machineId}/${localId}` : localId,
		name: child.name,
		status: child.status,
		pid: null,
		sessionId: null,
		activity: null,
		model: null,
		registered: false,
		inbound: "refuse",
		reach: "pull",
		tags: [],
		meta: {
			subagentOf: parent.id,
			subagentObserved: "1",
			subagentKey: child.key,
			...(parent.meta.machineId
				? { machineId: parent.meta.machineId, localId }
				: {}),
		},
		capabilities: {
			surface: parent.capabilities?.surface ?? "attached",
			inbox: false,
			wake: false,
			stop: false,
			transcript: false,
			subagents: false,
			status: child.status !== "gone",
		},
	};
}

export function changedChildren(
	before: ChildStatus[],
	after: ChildStatus[],
	notify: (child: ChildStatus) => void,
) {
	const previous = new Map(before.map((item) => [item.key, item.status]));
	for (const child of after)
		if (
			(child.status === "gone" || child.status === "idle") &&
			previous.get(child.key) !== child.status
		)
			notify(child);
}
