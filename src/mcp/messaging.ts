import { agentAddr, parseAddress } from "../address.ts";
import {
	agentSendText,
	messageText,
	receiptsText,
	terminalReplyText,
} from "../format.ts";
import type {
	HitlPayload,
	InboxRoomSummary,
	RoomDetail,
	RoomKind,
} from "../http/wire.ts";
import { schema as $ } from "../mcp-server.ts";
import { isOfflineInboxDetail } from "../receipt-label.ts";
import { RpcError } from "../rpc.ts";
import type { DeliveredMessage, Message, Receipt } from "../types.ts";
import { MAX_BLOCK_SECONDS } from "../types.ts";
import {
	type McpToolCtx,
	type PulsarToolSession,
	RESPOND_STATES,
	type SendResult,
	text,
	toHuman,
} from "./shared.ts";

export function registerMessagingTools(ctx: McpToolCtx) {
	const { withInboxNote, waitReply, tool, priority } = ctx;
	/** An agent-level receipt call; an older daemon gets a plain explanation. */
	async function receiptCall<T = { ok: boolean; state: string }>(
		s: PulsarToolSession,
		method: string,
		params: Record<string, unknown>,
	): Promise<T> {
		try {
			return await s.call<T>(method, params);
		} catch (e) {
			if (e instanceof RpcError && e.code === "unknown_method")
				throw new Error(
					"the pulsar daemon is older than this tool; run `pulsar stop` after upgrading (it restarts on next use)",
				);
			throw e;
		}
	}

	async function askAndWait(
		s: PulsarToolSession,
		args: {
			to: string;
			body: string;
			priority?: string;
			payload?: HitlPayload;
		},
		timeout: number,
	) {
		const sent = await s.call<SendResult>("send", {
			to: args.to,
			body: args.body,
			priority: args.priority ?? "urgent",
			expectReply: true,
			...(args.payload ? { payload: args.payload } : {}),
		});
		const r = await waitReply(s, sent.message.id, timeout);
		const ended = terminalReplyText(sent.message.id, r, sent.receipts);
		if (ended) return text(ended);
		if (r.event !== "reply" || !r.message) {
			return text(
				`No reply to ${sent.message.id} within ${timeout}s. Delivery:\n${receiptsText(sent.receipts)}\nA later reply will reach you as a normal message.`,
			);
		}
		return withInboxNote(
			s,
			`Reply from ${agentAddr(r.message.from.name)}:\n${r.message.body}\n(message ${r.message.id})`,
		);
	}

	/** Answers a message in its thread (`reply`; marks it replied). */
	async function replyTo(
		s: PulsarToolSession,
		messageId: string,
		body: string,
		p?: string,
	) {
		const r = await s.call<SendResult>("reply", {
			messageId,
			body,
			priority: p,
		});
		const offline = r.receipts.find((x) => isOfflineInboxDetail(x.detail));
		const hint = offline
			? offline.state === "held"
				? `\nHint: ${offline.agentName} is currently offline and holds incoming messages, so this message won't be read until it comes back online and accepts messages.`
				: `\nHint: ${offline.agentName} is currently offline, so this message won't be read until it comes back online.`
			: "";
		return withInboxNote(
			s,
			`Replied with ${r.message.id}:\n${receiptsText(r.receipts)}${hint}`,
		);
	}

	async function ackMessage(s: PulsarToolSession, messageId: string) {
		const r = await receiptCall(s, "msg.ack", { messageId });
		return text(
			r.state === "acked"
				? `Working on ${messageId}. respond done or reply when finished.`
				: `${messageId} is already ${r.state}.`,
		);
	}

	async function doneMessage(
		s: PulsarToolSession,
		messageId: string,
		result?: string,
	) {
		const r = await receiptCall<{
			ok: boolean;
			state: string;
			reply?: SendResult;
		}>(s, "msg.done", { messageId, result });
		if (!result) return text(`Marked ${messageId} done.`);
		const receipts = r.reply?.receipts ?? [];
		if (receipts.some((x) => x.state === "refused" || x.state === "failed"))
			return text(
				`Marked ${messageId} done, but the result could not be delivered:\n${receiptsText(receipts)}`,
			);
		const offline = receipts.find((x) => isOfflineInboxDetail(x.detail));
		if (offline) {
			const verb = offline.state === "held" ? "held" : "queued";
			const hint =
				offline.state === "held"
					? `Hint: ${offline.agentName} is currently offline and holds incoming messages, so this message won't be read until it comes back online and accepts messages.`
					: `Hint: ${offline.agentName} is currently offline, so this message won't be read until it comes back online.`;
			return text(
				`Marked ${messageId} done and ${verb} the result in ${offline.agentName}'s inbox:\n${receiptsText(receipts)}\n${hint}`,
			);
		}
		return text(`Marked ${messageId} done and sent the result.`);
	}

	async function nackMessage(
		s: PulsarToolSession,
		messageId: string,
		reason: string,
		retry: boolean,
	) {
		const r = await receiptCall(s, "msg.nack", { messageId, reason, retry });
		return text(
			r.state === "queued"
				? `${messageId} will come back to you later.`
				: `Declined ${messageId} (${r.state}).`,
		);
	}

	/** Searches your messages, or shows a thread with receipts. */
	async function history(
		s: PulsarToolSession,
		a: {
			query?: string;
			message_id?: string;
			thread_id?: string;
			limit?: number;
		},
	) {
		const r = await s.call<{ messages: Message[]; receipts?: Receipt[] }>(
			"history",
			{
				query: a.query,
				messageId: a.message_id,
				threadId: a.thread_id,
				limit: a.limit,
			},
		);
		if (r.messages.length === 0) return text("No messages found.");
		const asks = r.messages.filter(
			(m) => m.fromId !== s.me?.id && toHuman(m.fromId),
		);
		const latest = asks.reduce<Message | null>(
			(a, m) => (!a || m.createdAt > a.createdAt ? m : a),
			null,
		);
		const answer = latest
			? `\n\nTo answer your human operator: respond message_id=${latest.id} state=reply text=<answer>.`
			: "";
		const receipts = r.receipts?.length
			? `\n\nReceipts:\n${receiptsText(r.receipts)}`
			: "";
		return text(
			`${r.messages.map(messageText).join("\n")}${receipts}${answer}`,
		);
	}

	tool<{
		to: string;
		body: string;
		priority?: string;
		expect_reply?: boolean;
		await_reply?: boolean;
		timeout_seconds?: number;
		title?: string;
		goal?: string;
		kind?: RoomKind;
		members?: string[];
		pinned?: boolean;
		wake?: boolean;
		choices_json?: string;
		visual_kind?: "html" | "svg" | "markdown";
		visual_content?: string;
		visual_title?: string;
		secret_name?: string;
		secret_reason?: string;
		secret_env?: string;
		secret_ttl_sec?: number;
	}>(
		"send",
		{
			title: "Send a message",
			description:
				"Send to agent:<id>, operator, select:<terms>, or room:<slug>. Missing rooms auto-create (title, goal, kind, members, pinned). Supports choices/visual/secret HITL. await_reply=true waits.",
			input: $.object(
				{
					to: $.str({
						min: 1,
						description:
							"agent:<name-or-id>, operator, select:<terms>, or room:<slug>.",
					}),
					body: $.str({ min: 1, description: "The message. Plain text." }),
					priority,
					expect_reply: $.bool(
						"Tell recipients you are waiting for an answer.",
					),
					await_reply: $.bool(
						"Wait for the first reply and return it (expect_reply, urgent).",
					),
					timeout_seconds: $.int({
						min: 5,
						max: MAX_BLOCK_SECONDS,
						description: "With await_reply: how long to wait. Default 120.",
					}),
					title: $.str({ description: "room:<slug> only: optional title." }),
					goal: $.str({
						description: "room:<slug> only: shared goal shown on the board.",
					}),
					kind: $.oneOf(
						["room", "swarm", "committee"] as const,
						"room:<slug> only: 'room' (default), 'swarm' (mention-woken board), or 'committee'.",
					),
					members: $.strings(
						"room:<slug> only: member addresses (agent:<...> or select:<...>) to join.",
					),
					pinned: $.bool(
						"room:<slug> only: pin this message/brief to the board.",
					),
					wake: $.bool(
						"room:<slug> only: wake live room members even in swarm rooms.",
					),
					choices_json: $.str({
						description:
							"Optional HITL choices JSON array or {title?,options,multi?,allowCustom?}.",
					}),
					visual_kind: $.oneOf(
						["html", "svg", "markdown"] as const,
						"Optional sandboxed visual payload format.",
					),
					visual_content: $.str({
						description: "HTML, SVG, or Markdown content for visual payload.",
					}),
					visual_title: $.str({
						description: "Optional title for visual card.",
					}),
					secret_name: $.str({
						description: "operator only: request a 0600 temporary secret file.",
					}),
					secret_reason: $.str({ description: "Why the secret is needed." }),
					secret_env: $.str({
						description:
							"Optional suggested env var name (e.g. OPENAI_API_KEY).",
					}),
					secret_ttl_sec: $.int({
						min: 30,
						max: 900,
						description: "Secret file TTL in seconds (30-900, default 300).",
					}),
				},
				["to", "body"],
			),
			positional: ["to", "body"],
		},
		async (
			s,
			{
				to,
				body,
				priority: p,
				expect_reply,
				await_reply,
				timeout_seconds,
				title,
				goal,
				kind,
				members,
				pinned,
				wake,
				choices_json,
				visual_kind,
				visual_content,
				visual_title,
				secret_name,
				secret_reason,
				secret_env,
				secret_ttl_sec,
			},
		) => {
			let payload: HitlPayload | undefined;
			const kinds = [
				choices_json ? "choices" : null,
				visual_kind || visual_content ? "visual" : null,
				secret_name ? "secret" : null,
			].filter(Boolean);
			if (kinds.length > 1) {
				throw new Error(
					"Specify at most one HITL payload type (choices_json, visual_*, or secret_name).",
				);
			}
			if (choices_json) {
				const parsed = JSON.parse(choices_json) as unknown;
				payload = Array.isArray(parsed)
					? {
							kind: "choices",
							...(visual_title ? { title: visual_title } : {}),
							options: parsed as Extract<
								HitlPayload,
								{ kind: "choices" }
							>["options"],
						}
					: ({
							kind: "choices",
							...(parsed as Record<string, unknown>),
						} as HitlPayload);
			} else if (visual_kind || visual_content) {
				if (!visual_kind || !visual_content)
					throw new Error("visual_kind and visual_content are both required.");
				payload = {
					kind: "visual",
					format: visual_kind,
					content: visual_content,
					...(visual_title ? { title: visual_title } : {}),
				};
			} else if (secret_name) {
				payload = {
					kind: "secret",
					name: secret_name,
					...(secret_reason ? { reason: secret_reason } : {}),
					...(secret_env ? { envVar: secret_env } : {}),
					...(secret_ttl_sec !== undefined ? { ttlSec: secret_ttl_sec } : {}),
				};
			}
			const parsedTo = parseAddress(to);
			if (await_reply)
				return askAndWait(
					s,
					{ to, body, priority: p, payload },
					timeout_seconds ?? 120,
				);
			const r = await s.call<SendResult>("send", {
				to,
				body,
				priority: p,
				expectReply: expect_reply,
				...(payload ? { payload } : {}),
				...(title !== undefined ? { title } : {}),
				...(goal !== undefined ? { goal } : {}),
				...(kind !== undefined ? { kind } : {}),
				...(members !== undefined ? { members } : {}),
				...(pinned !== undefined ? { pinned } : {}),
				...(wake !== undefined ? { wake } : {}),
			});
			if (
				s.unread !== undefined &&
				r.receipts.some((x) => x.agentId === s.me?.id)
			) {
				s.unread = null;
			}
			if (parsedTo.kind === "room" && r.roomMessage) {
				const note = r.receipts.length
					? `\n${receiptsText(r.receipts)}`
					: (r.wokenWaiters ?? 0) > 0
						? ` (woke ${r.wokenWaiters} waiting agent${r.wokenWaiters === 1 ? "" : "s"})`
						: " (saved silently to room board; no agents woken)";
				return withInboxNote(
					s,
					`Posted #${r.roomMessage.seq} (${r.roomMessage.id}) to room:${r.roomMessage.roomSlug}${note}`,
				);
			}
			if (toHuman(r.message.to))
				return withInboxNote(
					s,
					r.message.replyTo
						? `Sent ${r.message.id} to operator, as a reply to ${r.message.replyTo}. It shows in your conversation in their Pulsar app.`
						: `Sent HITL request ${r.message.id} to operator. It shows in Needs You and your conversation in their Pulsar app.`,
				);
			return withInboxNote(s, agentSendText(r.message.id, r.receipts));
		},
	);

	const messageId = $.str({
		min: 1,
		description: "The id shown on the message, e.g. m_...",
	});

	tool<{
		message_id: string;
		state: "working" | "done" | "declined" | "reply";
		text?: string;
		choice_ids?: string[];
		retry?: boolean;
		priority?: string;
	}>(
		"respond",
		{
			title: "Respond to a message",
			description:
				"Answer or update the sender of a message (your operator too). state: working (started; call again on long work, or it is redelivered after 30 quiet minutes), reply (text: the answer), done (text: optional outcome), declined (text: the reason; retry=true to get it again later).",
			input: $.object(
				{
					message_id: messageId,
					state: $.oneOf(RESPOND_STATES, "working | reply | done | declined"),
					text: $.str({
						description: "The answer, outcome or reason ('' for working).",
					}),
					choice_ids: $.strings(
						"Optional selected choice ids for structured replies.",
					),
					retry: $.bool("declined only: deliver it to you again later."),
					priority,
				},
				["message_id", "state"],
			),
			positional: ["message_id", "state", "text"],
		},
		async (
			s,
			{ message_id, state, text: body, choice_ids, retry, priority: p },
		) => {
			const choicePrefix = choice_ids?.length
				? `Selected: ${choice_ids.join(", ")}`
				: "";
			const joined = [choicePrefix, body?.trim() ?? ""]
				.filter(Boolean)
				.join("\n\n");
			const t = joined || undefined;
			switch (state) {
				case "working":
					return ackMessage(s, message_id);
				case "done":
					return doneMessage(s, message_id, t);
				case "declined":
					if (!t) throw new Error("declined needs text: the reason");
					return nackMessage(s, message_id, t, retry === true);
				case "reply":
					if (!t) throw new Error("reply needs text: the answer");
					return replyTo(s, message_id, t, p);
			}
		},
	);

	tool<{
		target?: string;
		since_seq?: number;
		limit?: number;
		mark_read?: boolean;
		query?: string;
		message_id?: string;
		thread_id?: string;
	}>(
		"inbox",
		{
			title: "Read inbox, history, or room",
			description:
				"Read unread messages (marks read unless mark_read=false), or pass target='room:<slug>' for a room thread. query/message_id/thread_id: search history or show thread.",
			input: $.object({
				target: $.str({
					description: "Optional room:<slug> to read messages from a bus room.",
				}),
				since_seq: $.int({
					min: 0,
					description:
						"With target='room:<slug>': only messages after this sequence number.",
				}),
				limit: $.int({ min: 1, max: 100 }),
				mark_read: $.bool(),
				query: $.str({
					description: "Search your history; an id (m_...) shows that message.",
				}),
				message_id: $.str({
					description: "Show this message's thread and receipts.",
				}),
				thread_id: $.str({ description: "Show this whole thread." }),
			}),
		},
		async (
			s,
			{ target, since_seq, limit, mark_read, query, message_id, thread_id },
		) => {
			if (target?.trim()) {
				const addr = parseAddress(target.trim());
				if (addr.kind !== "room") {
					throw new Error(`inbox target expects room:<slug>, got "${target}".`);
				}
				const r = await s.call<RoomDetail & { text?: string }>("inbox", {
					target: target.trim(),
					...(since_seq !== undefined ? { sinceSeq: since_seq } : {}),
					limit,
					markRead: mark_read,
				});
				return withInboxNote(
					s,
					r.text ?? `room:${addr.slug}: ${r.messages.length} message(s)`,
				);
			}
			if (query || message_id || thread_id)
				return history(s, { query, message_id, thread_id, limit });
			// Read: the next unread note is news again, even at the same count.
			ctx.clearTold(s.me?.id ?? "");
			const r = await s.call<{
				messages: DeliveredMessage[];
				held: number;
				acked?: string[];
				rooms?: InboxRoomSummary[];
			}>("inbox", { limit, markRead: mark_read });
			if (s.unread !== undefined && mark_read !== false) {
				if (r.messages.length < (limit ?? 20)) {
					s.unread = 0;
					s.unreadAt = Date.now();
				} else {
					s.unread = null;
				}
			}
			const acked = r.acked?.length
				? `\nStill open (respond done or reply): ${r.acked.join(", ")}.`
				: "";
			const roomSummaries = r.rooms?.length
				? `\nRooms with updates/pins:\n${r.rooms
						.map((rm) => {
							const preview = rm.latestPinnedPreview
								? ` · pin: ${rm.latestPinnedPreview}`
								: "";
							return `- room:${rm.slug} [${rm.kind}] (${rm.unread} unread, ${rm.pinnedCount} pinned)${preview} — read via inbox target="room:${rm.slug}"`;
						})
						.join("\n")}`
				: "";
			const held = `${r.held ? `\n${r.held} held by your inbound policy (set_identity inbound=accept releases them).` : ""}${acked}${roomSummaries}`;
			if (r.messages.length === 0) return text(`No unread messages.${held}`);
			return text(
				`${r.messages.length} message(s):\n${r.messages.map(messageText).join("\n")}${held}`,
			);
		},
	);
}
