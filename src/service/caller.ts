import type { Registration } from "../types.ts";

export type Principal =
	| { kind: "agent"; agentId: string }
	| { kind: "terminal" }
	| {
			kind: "human";
			login: string;
			node: string;
			nodeId?: string;
			name?: string;
			os?: string;
			verified?: boolean;
	  }
	| { kind: "peer"; machineId: string; node: string };

export function principalLabel(p: Principal): string {
	switch (p.kind) {
		case "agent":
			return `agent:${p.agentId}`;
		case "terminal":
			return "terminal";
		case "human":
			return `human:${p.login}@${p.node}`;
		case "peer":
			return `peer:${p.machineId}`;
	}
}

export interface Caller {
	nativeWakeOnly?: true;
	principal: Principal;
	readonly closed: AbortSignal;
	legacyPushOnly?: boolean;
	emit(event: string, data: unknown): void;
	close?(reason: string): void;
}

export type Role = Registration["role"];

export const OPERATOR_ID = "cli:operator";

export function agentIdOf(principal: Principal): string | null {
	return principal.kind === "agent" ? principal.agentId : null;
}

export function requesterOf(p: Principal): string {
	return p.kind === "human" ? `node:${p.nodeId ?? p.node}` : p.kind;
}
