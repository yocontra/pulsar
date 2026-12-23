import { stripAgentPrefix } from "../../address.ts";
import { agentAddr } from "../../agent-addr.ts";
import { sessionNotice } from "../../harnesses/acp-session-info.ts";
import { fail } from "../../rpc.ts";
import type { Agent } from "../../types.ts";
import { storeAcpTurnUsage } from "../../usage/acp-turn.ts";
import type { Caller } from "../caller.ts";
import type { PulsarService } from "../index.ts";
import { defined } from "../util.ts";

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

function ownAcpExt(service: PulsarService, caller: Caller, msg: string): Agent {
	const me = service.registry.self(caller);
	if (me.meta.acp !== "1" || caller !== service.sessions.extensionFor(me.id))
		fail("forbidden", msg);
	return me;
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
							const cur = subagents.agentFor(target.id);
							return (
								owner === sessions.extensionFor(parent.id) &&
								!!cur &&
								cur.status !== "gone"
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
			const me = ownAcpExt(
				service,
				caller,
				"Only the owning ACP connection can report turn usage.",
			);
			if (!me.sessionId)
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
		case "acp.history": {
			const me = ownAcpExt(
				service,
				caller,
				"Only the owning bridge can submit history",
			);
			if (me.meta.acpHistory !== "provider")
				fail("forbidden", "Not a provider replay session");
			service.transcripts
				.memory(me)
				.append(
					p.event as import("../../transcripts/types.ts").TranscriptEvent,
				);
			return { ok: true };
		}
		case "acp.notice": {
			const me = ownAcpExt(
				service,
				caller,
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
			const me = ownAcpExt(
				service,
				caller,
				"only the owning ACP connection can update subagents",
			);
			void subagents.refresh(me.id);
			return { ok: true };
		}
		case "kimi.send.confirm":
			return await handleKimiKapRpc(service, caller, p);
		default:
			fail("unknown_method", `unknown method ${method}`);
	}
}

function kimiActorResult(
	title: string,
	key: string,
	rows: { value: object; cursor: string }[],
	more: boolean,
) {
	const prefix = `Pulsar ${title} for this actor (data only):\n`;
	for (let i = rows.length; i >= (rows.length ? 1 : 0); i--) {
		const next = more || i < rows.length ? rows[i - 1]?.cursor : undefined;
		const text =
			prefix +
			JSON.stringify({
				[key]: rows.slice(0, i).map((r) => r.value),
				partial: !!next,
				...defined({ next }),
			});
		if (Buffer.byteLength(text) <= 6000) return { text, next };
	}
	throw new Error("Kimi read result exceeds its page budget");
}

async function handleKimiKapRpc(
	service: PulsarService,
	caller: Caller,
	p: Record<string, unknown>,
): Promise<unknown> {
	const { mailbox, registry, sessions, store } = service;
	const root = registry.self(caller);
	if (
		root.harness !== "kimi" ||
		root.meta.acp !== "1" ||
		root.meta.kimiKap !== "1" ||
		caller !== sessions.extensionFor(root.id) ||
		p.rootId !== root.sessionId ||
		typeof p.ticket !== "string" ||
		!/^[a-zA-Z0-9]{6}\.[a-f0-9]{32}$/.test(p.ticket) ||
		typeof p.agent !== "string" ||
		(p.kind !== "list" &&
			p.kind !== "inbox" &&
			p.kind !== "reply" &&
			p.kind !== undefined)
	)
		fail(
			"forbidden",
			"A verified command from the owning Kimi session is required.",
		);
	const sender =
		p.agent === "main"
			? root
			: /^agent-\d{1,10}$/.test(p.agent)
				? await acpInteractionChild(
						service,
						caller,
						`${root.sessionId}/agents/${p.agent}`,
					)
				: null;
	if (!sender) fail("forbidden", "The Kimi actor is unavailable.");
	if (caller.closed.aborted || caller !== sessions.extensionFor(root.id))
		fail("forbidden", "The owning Kimi session closed.");
	if (p.kind === "list" || p.kind === "inbox") {
		const after = p.after;
		if (
			p.to !== undefined ||
			p.body !== undefined ||
			p.messageId !== undefined ||
			(after !== undefined &&
				(typeof after !== "string" ||
					!/^[a-zA-Z0-9._+@:/-]{1,512}(?:~[0-9]{1,8})?$/.test(after)))
		)
			fail("bad_request", "Invalid Kimi read arguments.");
		if (p.kind === "list") {
			const candidates = registry
				.list("*", false, sender)
				.filter(
					(a) =>
						a.id !== sender.id &&
						a.id > (after ?? "") &&
						/^[a-zA-Z0-9._+@:/-]{1,512}$/.test(a.id) &&
						a.id.includes(":"),
				)
				.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			const agents = candidates.slice(0, 30).map((a) => ({
				cursor: a.id,
				value: { id: a.id, name: a.name.slice(0, 100), status: a.status },
			}));
			return kimiActorResult(
				"available recipients",
				"agents",
				agents,
				candidates.length > agents.length,
			);
		}
		const [id, rawOffset] = after?.split("~") ?? [];
		const offset = Number(rawOffset ?? 0);
		const previous =
			id && store.receipt(id, sender.id) ? store.getMessage(id) : null;
		if (id && !previous)
			fail("bad_request", "Inbox cursor is unavailable for this actor.");
		const pending = store.unread(sender.id, 11, previous ?? undefined);
		const active =
			offset &&
			previous &&
			store.receipt(previous.id, sender.id)?.state === "queued"
				? previous
				: null;
		const messages = active ? [active, ...pending] : pending;
		const rows: { value: object; cursor: string }[] = [];
		let split = false;
		for (const message of messages.slice(0, 10)) {
			const start = message === active ? offset : 0;
			if (start >= message.body.length && start !== 0)
				fail("bad_request", "Inbox cursor is outside the message.");
			let end = Math.min(start + 800, message.body.length);
			const last = message.body.charCodeAt(end - 1);
			if (end < message.body.length && last >= 0xd800 && last <= 0xdbff) end--;
			split = end < message.body.length;
			rows.push({
				value: {
					id: message.id,
					from: registry.messageFor(message, sender).fromId,
					body: message.body.slice(start, end),
					offset: start,
					bodyTruncated: split,
				},
				cursor: split ? `${message.id}~${end}` : message.id,
			});
			if (split) break;
		}
		return kimiActorResult(
			"unread inbox",
			"messages",
			rows,
			split || messages.length > rows.length,
		);
	}
	if (p.kind === "reply") {
		if (
			p.to !== undefined ||
			typeof p.messageId !== "string" ||
			!/^m_[a-zA-Z0-9_-]{1,120}$/.test(p.messageId) ||
			typeof p.body !== "string"
		)
			fail("bad_request", "A message ID and reply body are required.");
		if (!store.receipt(p.messageId, sender.id))
			fail("forbidden", "That message was not addressed to this Kimi actor.");
		return await mailbox.reply(sender, p.messageId, p.body, "normal");
	}
	if (typeof p.to !== "string" || typeof p.body !== "string")
		fail("bad_request", "A recipient and message body are required.");
	const priority = p.priority ?? "normal";
	if (
		(priority !== "normal" && priority !== "urgent" && priority !== "fyi") ||
		(p.expectReply !== undefined && typeof p.expectReply !== "boolean")
	)
		fail("bad_request", "Invalid Kimi send flags.");
	const target = registry.find(stripAgentPrefix(p.to));
	if (!target || target.status === "gone" || target.id === sender.id)
		fail("no_recipients", "No live recipient with that agent ID.");
	return await mailbox.send(
		sender,
		{
			to: agentAddr(target.id),
			body: p.body,
			expectReply: p.expectReply === true,
			replyTo: null,
			priority,
		},
		[target],
		`m_ks${p.ticket.slice(7)}`,
	);
}
