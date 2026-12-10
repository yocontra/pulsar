import { sessionNotice } from "../../harnesses/acp-session-info.ts";
import { RpcError } from "../../rpc.ts";
import type { Store } from "../../store.ts";
import type { Agent, PublicAgent } from "../../types.ts";
import { storeAcpTurnUsage } from "../../usage/acp-turn.ts";
import type { Caller } from "../caller.ts";
import type { ClaudeChildHooks } from "../claude-child-hooks.ts";
import type { Controls } from "../controls.ts";
import type { Deliveries } from "../delivery.ts";
import type { EventBus } from "../events.ts";
import type { PiChildren } from "../pi-children.ts";
import type { Registry } from "../registry.ts";
import type { Sessions } from "../sessions.ts";
import type { Subagents } from "../subagents.ts";

export interface AcpBindCtx {
	registry: Registry;
	sessions: Sessions;
	subagents: Subagents;
	claudeChildHooks: ClaudeChildHooks;
	controls: Controls;
	deliveries: Deliveries;
	events: EventBus;
	piChildren: PiChildren;
	store: Store;
	publicAgent(agent: Agent): PublicAgent;
}

export async function acpInteractionChild(
	ctx: { registry: Registry; sessions: Sessions; subagents: Subagents },
	caller: Caller,
	sessionId: unknown,
): Promise<Agent | undefined> {
	if (sessionId === undefined) return;
	const parent = ctx.registry.self(caller);
	if (
		parent.meta.acp !== "1" ||
		caller !== ctx.sessions.extensionFor(parent.id) ||
		typeof sessionId !== "string" ||
		!sessionId ||
		sessionId === parent.sessionId ||
		sessionId.length > 512
	)
		throw new RpcError(
			"forbidden",
			"the ACP child is not owned by this connection",
		);
	const child = await ctx.subagents.acpChildForSession(parent, sessionId);
	if (
		!child ||
		caller.closed.aborted ||
		caller !== ctx.sessions.extensionFor(parent.id)
	)
		throw new RpcError(
			"forbidden",
			"the ACP child is not owned by this connection",
		);
	return child;
}

export async function handleAcpBindRpc(
	ctx: AcpBindCtx,
	method: string,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const { registry } = ctx;
	switch (method) {
		case "acp.tool.bind": {
			const parent = registry.self(caller),
				owner = ctx.sessions.extensionFor(parent.id);
			if (
				!owner ||
				parent.meta.acpToolScope !== "1" ||
				ctx.sessions.role(caller) !== "cli" ||
				typeof p.proof !== "string" ||
				!/^[a-f0-9]{64}$/.test(p.proof) ||
				typeof p.callId !== "string" ||
				!/^[A-Za-z0-9_-]{1,160}$/.test(p.callId) ||
				typeof p.tool !== "string" ||
				!/^[a-z_]{1,50}$/.test(p.tool)
			)
				throw new RpcError("forbidden", "No managed MCP tool scope.");
			const resolved = await ctx.controls.askExtension(parent, {
				kind: "acp.tool.scope",
				...(parent.harness === "kilo" && { lineage: p.lineage }),
				callId: p.callId,
				proof: p.proof,
				tool: p.tool,
			});
			if (
				resolved?.result !== "ok" ||
				typeof resolved.sessionId !== "string" ||
				caller.closed.aborted ||
				owner !== ctx.sessions.extensionFor(parent.id)
			)
				throw new RpcError(
					"forbidden",
					"The provider did not verify the calling session.",
				);
			if (resolved.sessionId === parent.sessionId) {
				if (parent.harness === "qwen")
					ctx.claudeChildHooks.bindManagedRoot(
						caller,
						parent,
						() => ctx.sessions.extensionFor(parent.id) === owner,
						p.tool,
					);
				return { agent: ctx.publicAgent(parent) };
			}
			if (parent.harness === "antigravity") {
				const { waitForAntigravityChild } = await import(
					"../../harnesses/antigravity-children.ts"
				);
				if (
					!parent.sessionId ||
					!(await waitForAntigravityChild(
						parent.sessionId,
						resolved.sessionId,
						caller.closed,
					))
				) {
					throw new RpcError(
						"forbidden",
						"Antigravity did not verify the active descendant.",
					);
				}
			}
			const target = await acpInteractionChild(ctx, owner, resolved.sessionId);
			if (!target || caller.closed.aborted)
				throw new RpcError("forbidden", "The managed child is unavailable.");
			return {
				agent: ctx.publicAgent(
					ctx.claudeChildHooks.bindManaged(
						caller,
						owner,
						() => {
							const current = ctx.subagents.agentFor(target.id);
							return (
								owner === ctx.sessions.extensionFor(parent.id) &&
								!!current &&
								current.status !== "gone"
							);
						},
						parent,
						target,
						p.tool,
					),
				),
			};
		}
		case "acp.pi.steer":
		case "acp.steer": {
			const me = registry.self(caller);
			const owner = me.meta.acpSteerOwner ?? me.meta.acpPiOwner;
			if (
				(me.harness !== "pi" &&
					(me.harness !== "dirac" || method !== "acp.steer")) ||
				me.meta.acp !== "1" ||
				ctx.sessions.extensionFor(me.id) !== caller ||
				!owner
			)
				throw new RpcError(
					"forbidden",
					"This connection does not own managed ACP steering",
				);
			const messageId = String(p.messageId ?? "");
			if (p.phase === "reserve")
				return {
					ok: ctx.store.reserveAcpSteer(messageId, me.id, owner, me.harness),
				};
			if (
				p.phase !== "injected" &&
				p.phase !== "later" &&
				p.phase !== "uncertain"
			)
				throw new RpcError("bad_request", "Invalid managed ACP steering phase");
			ctx.deliveries.finishAcpSteer(me, messageId, p.phase);
			return { ok: true };
		}
		case "acp.usage.turn": {
			const me = registry.self(caller);
			if (
				!me.sessionId ||
				me.meta.acp !== "1" ||
				caller !== ctx.sessions.extensionFor(me.id)
			)
				throw new RpcError(
					"forbidden",
					"Only the owning ACP connection can report turn usage.",
				);
			if (
				storeAcpTurnUsage(
					ctx.store,
					{ ...me, sessionId: me.sessionId },
					{
						id: p.id,
						at: p.at,
						usage: p.usage,
					},
				)
			)
				ctx.events.emit("usage", { at: Date.now() });
			return { ok: true };
		}
		case "acp.notice": {
			const me = registry.self(caller);
			if (me.meta.acp !== "1" || caller !== ctx.sessions.extensionFor(me.id))
				throw new RpcError(
					"forbidden",
					"Only the owning ACP connection can send session notices.",
				);
			const target = await acpInteractionChild(ctx, caller, p.childSessionId);
			const notice = sessionNotice(target?.id ?? me.id, p);
			if (!notice)
				throw new RpcError("bad_request", "A session notice needs a title.");
			ctx.events.emit("sessionNotice", notice);
			return { ok: true };
		}
		case "pi.child":
			return ctx.piChildren.handle(caller, p);
		case "acp.children": {
			const me = registry.self(caller);
			if (me.meta.acp !== "1" || caller !== ctx.sessions.extensionFor(me.id))
				throw new RpcError(
					"forbidden",
					"only the owning ACP connection can update subagents",
				);
			void ctx.subagents.refresh(me.id);
			return { ok: true };
		}
		default:
			throw new RpcError("unknown_method", `unknown method ${method}`);
	}
}
