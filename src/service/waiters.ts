import type { Agent, DeliveredMessage } from "../types.ts";
import type { Caller } from "./caller.ts";
import { isLocalSubagentId, splitSubagentId } from "./pool.ts";
import { defined, toPublic } from "./util.ts";

export type WaitKind = "message" | "idle" | "reply" | "room" | "lane";

interface Waiter {
	caller: Caller;
	agentId: string;
	kind: WaitKind;
	target?: string;
	child?: Agent;
	scope?: string | null;
	laneMode?: "any" | "ready" | "done";
	resolve: (value: unknown) => void;
	timer: NodeJS.Timeout;
	onClose: () => void;
}

function childParent(child: Agent) {
	return child.meta.subagentOf ?? splitSubagentId(child.id)?.parentId;
}

/** Blocked `wait` calls: next message, agent idle/gone, reply, room, or lane. */
export class Waiters {
	private readonly waiters = new Set<Waiter>();
	private closed = false;

	add(
		caller: Caller,
		agentId: string,
		kind: WaitKind,
		target: string | undefined,
		timeoutMs: number,
		child?: Agent,
		scope?: string | null,
		laneMode?: "any" | "ready" | "done",
	): Promise<unknown> {
		if (this.closed || caller.closed.aborted)
			return Promise.resolve({ event: "closed" });
		return new Promise((resolve) => {
			const waiter: Waiter = {
				caller,
				agentId,
				kind,
				...defined({ target, child }),
				scope,
				...(laneMode ? { laneMode } : {}),
				resolve,
				timer: setTimeout(
					() => this.settle(waiter, { event: "timeout" }),
					timeoutMs,
				),
				// Nobody is left to hear a pending wait; drop it so it cannot take a later message.
				onClose: () => this.settle(waiter, { event: "closed" }),
			};
			caller.closed.addEventListener("abort", waiter.onClose, { once: true });
			this.waiters.add(waiter);
		});
	}

	/** Explicit child waits still observe their own parent with background discovery off. */
	childParents(): Set<string> {
		const parents = new Set<string>();
		for (const w of this.waiters) {
			if (!w.child || !isLocalSubagentId(w.child.id)) continue;
			const id = childParent(w.child);
			if (id) parents.add(id);
		}
		return parents;
	}

	reassign(fromId: string, toId: string) {
		for (const w of this.waiters) {
			if (w.agentId === fromId) w.agentId = toId;
			if (w.target === fromId) w.target = toId;
		}
	}

	private resolveIdleEvent(agent: Agent, event: "idle" | "gone") {
		const pub = toPublic(agent);
		for (const w of [...this.waiters])
			if (w.kind === "idle" && w.target === agent.id)
				this.settle(w, { event, agent: pub });
	}

	resolveIdle(agent: Agent) {
		if (agent.status === "idle") this.resolveIdleEvent(agent, "idle");
	}

	resolveGone(agent: Agent) {
		this.resolveIdleEvent(agent, "gone");
	}

	/** A confirmed parent shutdown ends waits even for temporarily missing children. */
	resolveChildrenGone(parentId: string) {
		for (const w of this.waiters) {
			if (w.child && w.target && childParent(w.child) === parentId)
				this.settle(w, {
					event: "gone",
					agent: toPublic({ ...w.child, id: w.target, status: "gone" }),
				});
		}
	}

	/** Wakes every `wait reply:<parentId>`. */
	resolveReplies(parentId: string, message: DeliveredMessage) {
		for (const w of [...this.waiters])
			if (w.kind === "reply" && w.target === parentId)
				this.settle(w, { event: "reply", message });
	}

	/** Settles every `wait reply:<parentId>` with `value` (a dead or declined message). */
	resolveReplyWaiters(parentId: string, value: unknown) {
		for (const w of [...this.waiters])
			if (w.kind === "reply" && w.target === parentId) this.settle(w, value);
	}

	/** Hands a reply to the live `ask` this agent is blocked on, if any. */
	takeReply(
		agentId: string,
		message: DeliveredMessage,
		scope?: string | null,
	): boolean {
		if (!message.replyTo) return false;
		for (const w of this.waiters) {
			if (
				w.kind === "reply" &&
				w.agentId === agentId &&
				w.scope === scope &&
				!w.caller.closed.aborted &&
				w.target === message.replyTo
			) {
				this.settle(w, { event: "reply", message });
				return true;
			}
		}
		return false;
	}

	/** Hands a message to the first live `wait` for this agent's next message. */
	takeMessage(
		agentId: string,
		message: DeliveredMessage,
		scope?: string | null,
	): boolean {
		for (const w of this.waiters) {
			if (
				w.kind === "message" &&
				w.agentId === agentId &&
				w.scope === scope &&
				!w.caller.closed.aborted
			) {
				this.settle(w, { event: "message", message });
				return true;
			}
		}
		return false;
	}

	/** Wakes every live `wait` listening on `room:<slug>` (except the sender itself). */
	takeRoom(
		slug: string,
		message: import("../http/wire.ts").RoomMessageInfo,
	): number {
		let count = 0;
		for (const w of [...this.waiters]) {
			if (
				w.kind === "room" &&
				w.target === slug &&
				w.agentId !== message.fromId &&
				!w.caller.closed.aborted
			) {
				this.settle(w, {
					event: "room",
					room: `room:${slug}`,
					roomMessage: message,
				});
				count++;
			}
		}
		return count;
	}

	/** Wakes every live `wait` listening on `lane:<slug>` matching its readiness mode. */
	takeLane(
		slug: string,
		action: string,
		taskId?: string,
		state?: { readyCount: number; terminal: boolean },
	): number {
		let count = 0;
		for (const w of [...this.waiters]) {
			if (w.kind !== "lane" || w.target !== slug || w.caller.closed.aborted)
				continue;
			const mode = w.laneMode ?? "any";
			let wakeAction = action;
			if (mode === "done") {
				if (!state?.terminal) continue;
				wakeAction = "completed";
			} else if (mode === "ready") {
				if (state) {
					if (state.readyCount > 0) wakeAction = "ready";
					else if (state.terminal) wakeAction = "completed";
					else continue;
				}
			}
			this.settle(w, {
				event: "lane",
				lane: `lane:${slug}`,
				action: wakeAction,
				...(taskId ? { taskId } : {}),
			});
			count++;
		}
		return count;
	}

	/** Pending waits held by one caller. */
	countFor(caller: Caller): number {
		let n = 0;
		for (const w of this.waiters) if (w.caller === caller) n++;
		return n;
	}

	get size() {
		return this.waiters.size;
	}

	/** Settle outstanding waits and keep later requests from blocking during shutdown. */
	close() {
		this.closed = true;
		for (const w of this.waiters) this.settle(w, { event: "closed" });
	}

	private settle(w: Waiter, value: unknown) {
		if (!this.waiters.delete(w)) return;
		clearTimeout(w.timer);
		w.caller.closed.removeEventListener("abort", w.onClose);
		w.resolve(value);
	}
}
