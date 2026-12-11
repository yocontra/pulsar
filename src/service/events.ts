import type {
	Approval,
	LaunchState,
	LimitWarning,
	SecurityNotice,
	ServerEvents,
	SubagentCounts,
	TurnKind,
	TurnSummary,
} from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import type { AgentStatus, Message, PublicAgent } from "../types.ts";
import type { NeedsYou } from "./registry.ts";

/** Everything the service announces. */
export interface ServiceEvents {
	sessionNotice: ServerEvents["sessionNotice"];
	sessionRekey: ServerEvents["sessionRekey"];
	agent: { action: "join" | "update" | "gone"; agent: PublicAgent };
	message: { message: Message; recipients: string[] };
	attention: { agentId: string; needsYou: NeedsYou | null };
	approval: { approval: Approval };
	security: SecurityNotice;
	subagents: { agentId: string; counts: SubagentCounts | undefined };
	pool: { machineId: string | null };
	"agent:status": {
		agentId: string;
		from: AgentStatus;
		to: AgentStatus;
		at: number;
	};
	"agent:turn": {
		agentId: string;
		kind: TurnKind;
		at: number;
		summary?: TurnSummary;
		conversation?: string;
	};
	notify: {
		kind: TurnKind;
		agentId: string;
		at: number;
		summary?: TurnSummary;
		title?: string;
		body?: string;
	};
	limit: LimitWarning;
	launch: LaunchState;
	usage: { at: number };
	git: { agentId: string };
	room: {
		slug: string;
		action: "created" | "updated" | "message" | "member" | "archived";
		message?: import("../http/wire.ts").RoomMessageInfo;
		seq?: number;
	};
	lane: ServerEvents["lane"];
	schedule: ServerEvents["schedule"];
	hitl: ServerEvents["hitl"];
	guardrails: ServerEvents["guardrails"];
}

export type ServiceEvent = keyof ServiceEvents;

type AnyHandler = <K extends ServiceEvent>(
	event: K,
	data: ServiceEvents[K],
) => void;

export class EventBus {
	private handlers = new Set<AnyHandler>();

	onAny(fn: AnyHandler): () => void {
		this.handlers.add(fn);
		return () => {
			this.handlers.delete(fn);
		};
	}

	on<K extends ServiceEvent>(
		event: K,
		fn: (data: ServiceEvents[K]) => void,
	): () => void {
		return this.onAny((e, data) => {
			if ((e as ServiceEvent) === event)
				fn(data as unknown as ServiceEvents[K]);
		});
	}

	emit<K extends ServiceEvent>(event: K, data: ServiceEvents[K]) {
		for (const fn of [...this.handlers]) {
			try {
				fn(event, data);
			} catch (err) {
				daemonLog(
					`eventbus listener error (${event}): ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	get size() {
		return this.handlers.size;
	}
}
