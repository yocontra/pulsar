import { randomBytes } from "node:crypto";
import { attachedDriver } from "../harnesses/index.ts";
import type { InterruptOutcome } from "../harnesses/types.ts";
import type { StopResult } from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";
import { type Principal, principalLabel } from "./caller.ts";
import { NativeHookStops } from "./native-hook-stops.ts";
import type { Registry } from "./registry.ts";
import type { Sessions } from "./sessions.ts";

/** How long an extension has to answer an interrupt. */
const EXTENSION_TIMEOUT_MS = 3000;

/**
 * Stop: interrupting an agent's current turn without ending its session.
 * Extension hosts (pi, omp) are asked through their pulsar extension; every
 * other harness through its driver. Callers authorize `stop` first. Each
 * attempt is written to the audit log.
 */
export class Interrupts {
	readonly hooks: NativeHookStops;
	private readonly registry: Registry;
	private readonly sessions: Sessions;
	private readonly store: Store;
	private pending = new Map<
		string,
		{ agentId: string; resolve: (o: InterruptOutcome) => void }
	>();

	constructor(deps: { registry: Registry; sessions: Sessions; store: Store }) {
		this.registry = deps.registry;
		this.sessions = deps.sessions;
		this.store = deps.store;
		this.hooks = new NativeHookStops(deps.store);
	}

	/** Cheap: whether Stop is offered for this agent. */
	can(agent: Agent): boolean {
		return this.registry.canStop(agent);
	}

	async stop(
		principal: Principal,
		agentId: string,
		child?: Agent,
	): Promise<StopResult> {
		const agent = child ?? this.registry.deliveryAgent(agentId);
		if (!agent || agent.status === "gone")
			fail("not_found", `no agent ${agentId}`);
		let outcome: InterruptOutcome;
		try {
			outcome = await this.run(agent);
		} catch (e) {
			outcome = {
				result: "unsupported",
				via: "error",
				detail: (e as Error).message,
			};
		}
		this.store.audit({
			principal: principalLabel(principal),
			op: "stop",
			target: agent.id,
			detail: [outcome.result, outcome.via, outcome.detail]
				.filter(Boolean)
				.join(" · "),
			ok: outcome.result !== "unsupported",
		});
		return { agentId: agent.id, ...outcome };
	}

	private run(agent: Agent): Promise<InterruptOutcome> {
		if (!this.can(agent))
			return Promise.resolve({
				result: "unsupported",
				via: agent.harness,
				detail: "This session has no supported Stop target",
			});
		const owner =
			agent.meta.acpChild === "1" ? agent.meta.subagentOf! : agent.id;
		const ext = this.sessions.extensionFor(owner);
		if (ext) {
			const requestId = randomBytes(8).toString("base64url");
			return new Promise((resolve) => {
				const timer = setTimeout(() => {
					this.pending.delete(requestId);
					resolve({
						result: "pending",
						via: "extension",
						detail: "The extension did not confirm whether the turn stopped.",
					});
				}, EXTENSION_TIMEOUT_MS);
				timer.unref?.();
				this.pending.set(requestId, {
					agentId: owner,
					resolve: (o) => {
						clearTimeout(timer);
						resolve(o);
					},
				});
				ext.emit("interrupt", {
					requestId,
					...(owner !== agent.id ? { childSessionId: agent.sessionId } : {}),
				});
			});
		}
		const root = this.registry.nativeStopRoot(agent);
		if (root) return this.hooks.request(agent, root);
		const driver = attachedDriver(agent);
		if (
			this.registry.claudeTurnStops.can(agent) &&
			!driver?.canInterrupt?.(agent)
		)
			return this.registry.claudeTurnStops.request(agent);
		if (!driver?.interrupt)
			return Promise.resolve({
				result: "unsupported",
				via: driver?.id ?? agent.harness,
				detail: "this harness cannot be interrupted from outside",
			});
		return driver.interrupt(agent);
	}

	/** `interrupt_result {requestId, result, detail?}` from an extension. */
	answer(agentId: string, p: Record<string, unknown>) {
		const id = String(p.requestId ?? "");
		const waiting = this.pending.get(id);
		// Only the agent that was asked may answer.
		if (!waiting || waiting.agentId !== agentId) return { ok: false };
		this.pending.delete(id);
		const r = p.result;
		waiting.resolve({
			result:
				r === "interrupted" || r === "not-running" || r === "pending"
					? r
					: "unsupported",
			via: "extension",
			...(typeof p.detail === "string" ? { detail: p.detail } : {}),
		});
		return { ok: true };
	}
}
