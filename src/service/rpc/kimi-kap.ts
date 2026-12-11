import { agentAddr, stripAgentPrefix } from "../../address.ts";
import { fail } from "../../rpc.ts";
import type { Caller } from "../caller.ts";
import type { PulsarService } from "../index.ts";
import { defined } from "../util.ts";
import { acpInteractionChild } from "./acp-bind.ts";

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

export async function handleKimiKapRpc(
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
			// Keep UTF-16 surrogate pairs together across page boundaries.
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
