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
	watcher: ServerEvents["watcher"];
	presence: ServerEvents["presence"];
	sessionChat: ServerEvents["sessionChat"];
	elevation: ServerEvents["elevation"];
	pluginErrors: ServerEvents["pluginErrors"];
}

export type ServiceEvent = keyof ServiceEvents;

type AnyHandler = <K extends ServiceEvent>(
	event: K,
	data: ServiceEvents[K],
) => void;

type PluginBusListener = (event: string, data: unknown) => void;

export class EventBus {
	private handlers = new Set<AnyHandler>();
	private pluginListeners = new Map<string, Set<PluginBusListener>>();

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

	/** Subscribe to any event name (core or `plugin:<id>:<name>`). */
	onName(event: string, fn: (data: unknown) => void): () => void {
		return this.onAny((e, data) => {
			if ((e as string) === event) fn(data);
		});
	}

	/** Subscribe to all events emitted by a specific plugin (`plugin:<id>:*`). */
	onPlugin(pluginId: string, fn: PluginBusListener): () => void {
		let set = this.pluginListeners.get(pluginId);
		if (!set) {
			set = new Set();
			this.pluginListeners.set(pluginId, set);
		}
		set.add(fn);
		return () => {
			set.delete(fn);
			if (set.size === 0) this.pluginListeners.delete(pluginId);
		};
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

	/** Emit a namespaced plugin event onto the unified bus and plugin SSE listeners. */
	emitPlugin(pluginId: string, event: string, data: unknown) {
		const full = `plugin:${pluginId}:${event}`;
		for (const fn of [...this.handlers]) {
			try {
				fn(full as ServiceEvent, data as ServiceEvents[ServiceEvent]);
			} catch (err) {
				daemonLog(
					`eventbus listener error (${full}): ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		const listeners = this.pluginListeners.get(pluginId);
		if (listeners) {
			for (const fn of [...listeners]) {
				try {
					fn(event, data);
				} catch (err) {
					daemonLog(
						`eventbus plugin listener error (${full}): ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}
	}

	get size() {
		return this.handlers.size;
	}
}
