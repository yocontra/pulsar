import { sessionNotice } from "../../harnesses/acp-session-info.ts";
import { fail } from "../../rpc.ts";
import type { Agent } from "../../types.ts";
import { storeAcpTurnUsage } from "../../usage/acp-turn.ts";
import type { Caller } from "../caller.ts";
import type { PulsarService } from "../index.ts";

export async function acpInteractionChild(
	service: Pick<PulsarService, "registry" | "sessions" | "subagents">,
	caller: Caller,
	sessionId: unknown,
): Promise<Agent | undefined> {
	if (sessionId === undefined) return;
	const parent = service.registry.self(caller);
	if (
		parent.meta.acp !== "1" ||
		caller !== service.sessions.extensionFor(parent.id) ||
		typeof sessionId !== "string" ||
		!sessionId ||
		sessionId === parent.sessionId ||
		sessionId.length > 512
	)
		fail("forbidden", "the ACP child is not owned by this connection");
	const child = await service.subagents.acpChildForSession(parent, sessionId);
	if (
		!child ||
		caller.closed.aborted ||
		caller !== service.sessions.extensionFor(parent.id)
	)
		fail("forbidden", "the ACP child is not owned by this connection");
	return child;
}

export async function handleAcpBindRpc(
	service: PulsarService,
	method: string,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const { registry, sessions, subagents, claudeChildHooks } = service;
	switch (method) {
		case "acp.tool.bind": {
			const parent = registry.self(caller);
			const owner = sessions.extensionFor(parent.id);
			if (
				!owner ||
				parent.meta.acpToolScope !== "1" ||
				sessions.role(caller) !== "cli" ||
				typeof p.proof !== "string" ||
				!/^[a-f0-9]{64}$/.test(p.proof) ||
				typeof p.callId !== "string" ||
				!/^[A-Za-z0-9_-]{1,160}$/.test(p.callId) ||
				typeof p.tool !== "string" ||
				!/^[a-z_]{1,50}$/.test(p.tool)
			)
				fail("forbidden", "No managed MCP tool scope.");
			const resolved = await service.controls.askExtension(parent, {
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
				owner !== sessions.extensionFor(parent.id)
			)
				fail("forbidden", "The provider did not verify the calling session.");
			if (resolved.sessionId === parent.sessionId) {
				if (parent.harness === "qwen")
					claudeChildHooks.bindManagedRoot(
						caller,
						parent,
						() => sessions.extensionFor(parent.id) === owner,
						p.tool,
					);
				return { agent: service.publicAgent(parent) };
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
				)
					fail(
						"forbidden",
						"Antigravity did not verify the active descendant.",
					);
			}
			const target = await acpInteractionChild(
				service,
				owner,
				resolved.sessionId,
			);
			if (!target || caller.closed.aborted)
				fail("forbidden", "The managed child is unavailable.");
			return {
				agent: service.publicAgent(
					claudeChildHooks.bindManaged(
						caller,
						owner,
						() => {
							const current = subagents.agentFor(target.id);
							return (
								owner === sessions.extensionFor(parent.id) &&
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
				sessions.extensionFor(me.id) !== caller ||
				!owner
			)
				fail("forbidden", "This connection does not own managed ACP steering");
			const messageId = String(p.messageId ?? "");
			if (p.phase === "reserve")
				return {
					ok: service.store.reserveAcpSteer(
						messageId,
						me.id,
						owner,
						me.harness,
					),
				};
			if (
				p.phase !== "injected" &&
				p.phase !== "later" &&
				p.phase !== "uncertain"
			)
				fail("bad_request", "Invalid managed ACP steering phase");
			service.deliveries.finishAcpSteer(me, messageId, p.phase);
			return { ok: true };
		}
		case "acp.usage.turn": {
			const me = registry.self(caller);
			if (
				!me.sessionId ||
				me.meta.acp !== "1" ||
				caller !== sessions.extensionFor(me.id)
			)
				fail(
					"forbidden",
					"Only the owning ACP connection can report turn usage.",
				);
			if (
				storeAcpTurnUsage(
					service.store,
					{ ...me, sessionId: me.sessionId },
					{ id: p.id, at: p.at, usage: p.usage },
				)
			)
				service.events.emit("usage", { at: Date.now() });
			return { ok: true };
		}
		case "acp.notice": {
			const me = registry.self(caller);
			if (me.meta.acp !== "1" || caller !== sessions.extensionFor(me.id))
				fail(
					"forbidden",
					"Only the owning ACP connection can send session notices.",
				);
			const target = await acpInteractionChild(
				service,
				caller,
				p.childSessionId,
			);
			const notice = sessionNotice(target?.id ?? me.id, p);
			if (!notice) fail("bad_request", "A session notice needs a title.");
			service.events.emit("sessionNotice", notice);
			return { ok: true };
		}
		case "pi.child":
			return service.piChildren.handle(caller, p);
		case "acp.children": {
			const me = registry.self(caller);
			if (me.meta.acp !== "1" || caller !== sessions.extensionFor(me.id))
				fail(
					"forbidden",
					"only the owning ACP connection can update subagents",
				);
			void subagents.refresh(me.id);
			return { ok: true };
		}
		default:
			fail("unknown_method", `unknown method ${method}`);
	}
}
