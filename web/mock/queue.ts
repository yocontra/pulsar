import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import { validImageRefs } from "../../src/upload-images.ts";
import { agentById, type MockAgent } from "./data.ts";
import {
	badRequest,
	bodyObj,
	CONFIRM_ABOVE,
	enumParam,
	err,
	faultsState,
	HARNESS_NAMES,
	holdFor,
	intParam,
	LOGIN,
	MAX_DRIFT,
	notFound,
	param,
	rand,
	STEADY,
	sentByClientId,
	sessionOf,
	TOKEN_MS,
} from "./http.ts";
import { forParentBody, subagentById } from "./subagents.ts";
import { appendLine, appendOperatorTurn } from "./transcript.ts";

export class QueueMockError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
const queues = new Map<string, W.QueueItem[]>();
const WHY_HANDED =
	"It's with the session already and lands when the current turn ends. Stop the turn to have it land now.";

export const stateForWake = (
	wake: W.Wake,
	priority: W.Priority,
): W.QueueState | null =>
	wake === "held"
		? "held"
		: wake === "queued"
			? "offline"
			: wake === "inbox-only" || priority === "fyi"
				? "next-turn"
				: null;

export interface SeedItem {
	messageId?: string;
	from?: { id: string; name: string };
	mine?: boolean;
	body: string;
	state: W.QueueState;
	priority?: W.Priority;
	createdAt?: number;
}
let n = 0;

export function enqueue(agentId: string, seed: SeedItem): W.QueueItem {
	const mine = seed.mine ?? true;
	const handed = seed.state === "idle";
	const offline = seed.state === "offline";
	const noPush = seed.state === "next-turn" && seed.priority !== "fyi";
	const item: W.QueueItem = {
		messageId: seed.messageId ?? `mq_${Date.now().toString(36)}_${n++}`,
		agentId,
		from: seed.from ?? { id: "user:me@example.com", name: "You" },
		mine,
		body: seed.body,
		priority: seed.priority ?? "normal",
		createdAt: seed.createdAt ?? Date.now(),
		state: seed.state,
		detail: null,
		attempt: seed.state === "retrying" ? 2 : 1,
		dueAt: null,
		where: offline ? "outbox" : "home",
		canWithdraw: !handed,
		canPromote: !handed && !offline && !noPush,
		canEdit: mine && !handed,
		why: {
			...(handed && { withdraw: WHY_HANDED }),
			...(handed
				? { promote: WHY_HANDED }
				: offline
					? {
							promote:
								"Its machine is offline; it goes when the machine is back",
						}
					: noPush
						? {
								promote:
									"This agent can't take it now; it reads its inbox at its next turn",
							}
						: {}),
			...(!mine
				? { edit: "Only your own messages can be edited" }
				: handed
					? { edit: WHY_HANDED }
					: {}),
		},
	};
	queues.set(agentId, [...(queues.get(agentId) ?? []), item]);
	return item;
}
export const queueList = (agentId: string): W.QueueList => ({
	agentId,
	items: [...(queues.get(agentId) ?? [])],
});
export const queueReset = (agentId?: string) =>
	agentId ? queues.delete(agentId) : queues.clear();

export async function queueAct(
	agentId: string,
	messageId: string,
	action: "withdraw" | "promote" | "edit",
	body: unknown,
	checkOthers: () => Promise<void>,
): Promise<{ ok: true; receipt: W.Receipt | null }> {
	const list = queues.get(agentId) ?? [];
	const item = list.find((i) => i.messageId === messageId);
	if (!item)
		throw new QueueMockError(404, "not_found", `no message ${messageId}`);
	if (action === "edit") {
		if (!item.mine)
			throw new QueueMockError(
				403,
				"forbidden",
				"Only your own messages can be edited",
			);
		if (typeof body !== "string" || !body.trim())
			throw new QueueMockError(400, "bad_request", "`body` is empty");
	} else if (!item.mine) await checkOthers();
	const allowed =
		action === "withdraw"
			? item.canWithdraw
			: action === "promote"
				? item.canPromote
				: item.canEdit;
	if (!allowed)
		throw new QueueMockError(
			action === "promote" && item.state === "offline" ? 503 : 409,
			action === "promote" && item.state === "offline"
				? "unreachable"
				: "conflict",
			item.why[action] ?? "It is no longer waiting",
		);
	const receipt = (state: W.Receipt["state"]): W.Receipt => ({
		messageId,
		agentId,
		agentName: agentId,
		state,
		via: action === "withdraw" ? "operator" : "extension",
		detail: action === "withdraw" ? "withdrawn by me@example.com" : null,
		updatedAt: Date.now(),
	});
	if (action === "edit") {
		item.body = (body as string).trim();
		return { ok: true, receipt: receipt("queued") };
	}
	queues.set(
		agentId,
		list.filter((i) => i !== item),
	);
	return {
		ok: true,
		receipt: receipt(action === "withdraw" ? "withdrawn" : "sent"),
	};
}

type Step = {
	at: number;
	state: W.ReceiptState;
	detail: string | null;
	reply?: string;
};
export interface SentRecord {
	message: W.Message;
	receipts: Map<string, W.ReceiptRow>;
	replies: W.DeliveredMessage[];
	plan: Map<string, Step[]>;
}
export const sent = new Map<string, SentRecord>();
const tokens = new Map<
	string,
	{ key: string; ids: Set<string>; expiresAt: number }
>();
const wakeOf = (a: MockAgent, priority: W.Priority): W.Wake =>
	a.wake === "wakes" && priority === "fyi" ? "inbox-only" : a.wake;
const REPLIES = [
	"on it",
	"ack \u2014 pausing refresh() changes",
	"done, pushed to my branch",
	"no conflicts here",
	"will do after the current test run",
];
const SEND_KEYS = new Set(
	"imageRefs to ids body priority expectReply dryRun resolveToken viaParent clientId".split(
		" ",
	),
);
const RECEIPT_STATES =
	"failed replied refused held queued sent delivered read acked done nacked expired dead withdrawn unknown".split(
		" ",
	) as W.ReceiptState[];
const RECEIPT_ORDER = Object.fromEntries(
	RECEIPT_STATES.map((s, i) => [s, i]),
) as Record<W.ReceiptState, number>;

export function receiptsOf(
	s: SentRecord,
	q: { state?: W.ReceiptState; cursor?: string | null; limit?: number } = {},
): W.ReceiptsPage {
	const all = [...s.receipts.values()];
	const totals: W.ReceiptsPage["totals"] = {};
	for (const r of all) totals[r.state] = (totals[r.state] ?? 0) + 1;
	const items = all
		.filter((r) => !q.state || r.state === q.state)
		.sort(
			(a, b) =>
				RECEIPT_ORDER[a.state] - RECEIPT_ORDER[b.state] ||
				a.agentName.localeCompare(b.agentName),
		)
		.map((r) => ({ ...r }));
	const offset = q.cursor
		? Number(Buffer.from(q.cursor, "base64url").toString().slice(1))
		: 0;
	const slice = items.slice(offset, offset + (q.limit ?? 100));
	const next = offset + slice.length;
	return {
		message: s.message,
		totals,
		items: slice,
		total: items.length,
		replies: s.replies,
		nextCursor:
			next < items.length
				? Buffer.from(`o${next}`).toString("base64url")
				: null,
	};
}

export function advanceReceipts(now: number) {
	for (const s of sent.values())
		for (const [agentId, steps] of s.plan)
			while (steps.length && steps[0]!.at <= now) {
				const st = steps.shift()!;
				const r = s.receipts.get(agentId)!;
				Object.assign(r, {
					state: st.state,
					detail: st.detail,
					via: st.state === "sent" ? "socket" : r.via,
					updatedAt: now,
				});
				if (st.reply) {
					r.reply = st.reply;
					const a = agentById.get(agentId)!;
					s.replies.push({
						id: `m_${now.toString(36)}${Math.floor(rand() * 0xffff).toString(16)}`,
						threadId: s.message.threadId,
						fromId: a.id,
						fromName: a.name,
						to: "user",
						body: st.reply,
						priority: "normal",
						replyTo: s.message.id,
						expectReply: false,
						createdAt: now,
						from: {
							id: a.id,
							name: a.name,
							harness: a.harness,
							project: a.project,
						},
					});
				}
			}
}

export function mountSendRoutes(
	app: Hono,
	deps: {
		row: (a: MockAgent) => W.AgentRow;
		matching: (s: string) => MockAgent[];
		sortAgents: (l: MockAgent[]) => MockAgent[];
		wakeTotals: (l: { wake: W.Wake }[]) => Record<W.Wake, number>;
		echoTranscript: (agentId: string, event: W.TranscriptEvent) => void;
	},
) {
	const dryRun = (
		key: string,
		targets: MockAgent[],
		priority: W.Priority,
	): W.DryRun => {
		const rows = targets.map((a) => ({
			...deps.row(a),
			wake: wakeOf(a, priority),
		}));
		const byMachine = new Map<string, W.MachineCount>();
		for (const r of rows) {
			const m = byMachine.get(r.machineId);
			if (m) m.count++;
			else
				byMachine.set(r.machineId, {
					machineId: r.machineId,
					machine: r.machine ?? r.machineId,
					count: 1,
				});
		}
		const resolveToken = `rt_${Math.floor(rand() * 1e12).toString(36)}`;
		const expiresAt = Date.now() + TOKEN_MS;
		tokens.set(resolveToken, {
			key,
			ids: new Set(targets.map((a) => a.id)),
			expiresAt,
		});
		return {
			dryRun: true,
			count: rows.length,
			machines: byMachine.size,
			breakdown: [...byMachine.values()].sort((a, b) => b.count - a.count),
			totals: deps.wakeTotals(rows),
			resolveToken,
			expiresAt,
			preview: rows.slice(0, 20),
		};
	};
	const subTarget = (id: string): MockAgent | undefined => {
		const sub = subagentById(id);
		const parent = sub && agentById.get(sub.parentId);
		return sub && parent && sub.messaging.mode === "direct"
			? { ...parent, id: sub.id, name: sub.name, status: "busy" }
			: undefined;
	};

	app.post("/send", async (c) => {
		const o = await bodyObj(c.req.raw);
		for (const k of Object.keys(o))
			if (!SEND_KEYS.has(k))
				throw badRequest(`request: unrecognized key "${k}"`);
		const str = (k: string) => {
			if (o[k] !== undefined && typeof o[k] !== "string")
				throw badRequest(`${k}: expected a string`);
			return o[k] as string | undefined;
		};
		const bool = (k: string) => {
			if (o[k] !== undefined && typeof o[k] !== "boolean")
				throw badRequest(`${k}: expected a boolean`);
			return Boolean(o[k]);
		};
		const priority = (o.priority ?? "normal") as W.Priority;
		if (!["urgent", "normal", "fyi"].includes(priority))
			throw badRequest("priority: expected urgent, normal or fyi");
		if (
			o.ids !== undefined &&
			!(Array.isArray(o.ids) && o.ids.every((x) => typeof x === "string"))
		)
			throw badRequest("ids: expected an array of strings");
		if (o.imageRefs !== undefined && !validImageRefs(o.imageRefs))
			throw badRequest("invalid uploaded images");

		let idsRaw = o.ids as string[] | undefined;
		let bodyText = str("body") ?? "";
		const subId = idsRaw?.find((id) => id.includes("/sub:"));
		if (subId) {
			const sub = subagentById(subId);
			if (!sub) throw notFound(`no subagent ${subId}`);
			if (sub.messaging.mode !== "direct") {
				if (!bool("viaParent") || idsRaw!.length !== 1)
					throw err(409, "subagent_unreachable", sub.messaging.note, {
						parentId: sub.parentId,
						note: sub.messaging.note,
					});
				idsRaw = [sub.parentId];
				bodyText = forParentBody(sub, bodyText);
			}
		}
		const clientId = str("clientId");
		const isDry = bool("dryRun");
		if (clientId && !isDry && sentByClientId.has(clientId))
			return c.json(sentByClientId.get(clientId));

		const ids = idsRaw?.length ? [...new Set(idsRaw)] : null;
		const to = (str("to") ?? "").trim();
		if (!ids && !to) throw badRequest("give `to` (a selector) or `ids`");
		if (ids && to) throw badRequest("give `to` or `ids`, not both");
		const key = ids ? `ids:${[...ids].sort().join(",")}` : `to:${to}`;
		const targets = deps.sortAgents(
			ids
				? ids
						.map((id) => agentById.get(id) ?? subTarget(id))
						.filter((a): a is MockAgent => !!a && a.status !== "offline")
				: deps.matching(to),
		);
		if (isDry) return c.json(dryRun(key, targets, priority));
		if (!targets.length)
			throw err(
				404,
				"no_recipients",
				ids ? "none of those agents is live" : `no live agent matches "${to}"`,
			);
		const conflict = (code: string, message: string) =>
			err(409, code, message, { ...dryRun(key, targets, priority) });
		const resolveToken = str("resolveToken");
		if (resolveToken) {
			const token = tokens.get(resolveToken);
			tokens.delete(resolveToken);
			if (!token || token.expiresAt <= Date.now() || token.key !== key)
				throw conflict(
					"stale_token",
					"the resolve token expired or belongs to another send; confirm again",
				);
			const nowSet = new Set(targets.map((a) => a.id));
			let diff = 0;
			for (const id of nowSet) if (!token.ids.has(id)) diff++;
			for (const id of token.ids) if (!nowSet.has(id)) diff++;
			if (diff / Math.max(token.ids.size, 1) > MAX_DRIFT)
				throw conflict(
					"drift",
					`the recipients changed since the dry run (${token.ids.size} \u2192 ${targets.length}); confirm again`,
				);
		} else if (targets.length > CONFIRM_ABOVE)
			throw conflict(
				"confirm",
				`a send to ${targets.length} agents needs a dry run first; confirm with its resolveToken`,
			);

		const now = Date.now();
		const id = `m_${now.toString(36)}${Math.floor(rand() * 0xffffffff).toString(16)}`;
		const message: W.Message = {
			id,
			threadId: id,
			fromId: `user:${LOGIN}`,
			fromName: "user",
			to: ids
				? ids.length <= 10
					? `id=${ids.join("|")}`
					: `ids:${ids.length}`
				: to,
			body: bodyText,
			...(o.imageRefs?.length ? { imageRefs: o.imageRefs as string[] } : {}),
			priority,
			replyTo: null,
			expectReply: bool("expectReply"),
			createdAt: now,
		};
		const s: SentRecord = {
			message,
			receipts: new Map(),
			replies: [],
			plan: new Map(),
		};
		for (const a of targets) {
			const w = wakeOf(a, priority);
			const offline = w === "queued";
			s.receipts.set(a.id, {
				messageId: id,
				agentId: a.id,
				agentName: a.name,
				state: "queued",
				via: null,
				detail: offline ? `waiting, ${a.machine} is offline` : null,
				updatedAt: now,
				machineId: a.machineId,
				machine: a.machine,
				harness: a.harness,
			});
			const steps: Step[] = [];
			if (!offline) {
				const t0 = now + 200 + rand() * 1500;
				if (w === "held")
					steps.push({
						at: t0,
						state: "held",
						detail: "held by the agent's inbound policy",
					});
				else if (w === "refuses")
					steps.push({
						at: t0,
						state: "refused",
						detail: "the agent refuses messages",
					});
				else if (rand() < 0.02 && !STEADY)
					steps.push({
						at: t0,
						state: "failed",
						detail: "harness socket closed",
					});
				else {
					steps.push({
						at: t0,
						state: "sent",
						detail: `handed to ${HARNESS_NAMES[a.harness] ?? a.harness}`,
					});
					if (w === "wakes")
						steps.push({
							at: t0 + 400 + rand() * 1500,
							state: "delivered",
							detail: "in its conversation",
						});
					steps.push({
						at: t0 + 1500 + rand() * 3000,
						state: "read",
						detail: null,
					});
					if (message.expectReply && rand() < 0.45)
						steps.push({
							at: t0 + 3000 + rand() * 8000,
							state: "replied",
							detail: null,
							reply: REPLIES[Math.floor(rand() * REPLIES.length)],
						});
				}
			}
			s.plan.set(a.id, steps);
		}
		sent.set(id, s);
		const only = targets.length === 1 ? targets[0]! : null;
		const waits = only ? stateForWake(only.wake, priority) : null;
		if (only && waits)
			enqueue(only.id, {
				messageId: id,
				body: message.body,
				state: waits,
				priority,
			});
		if (only && wakeOf(only, priority) !== "queued") {
			const proven = sessionOf(c.req.raw) !== null;
			const echo = () => {
				const e = proven
					? appendOperatorTurn(only, message.body, id)
					: appendLine(only, message.body, "peer", {
							from: "Pulsar app",
							pulsar: { sender: "app", messageId: id, machine: "studio" },
						});
				deps.echoTranscript(only.id, e);
			};
			if (faultsState.echoHold) {
				const h = holdFor(faultsState.echoHold);
				h.waiting++;
				void h.gate.then(() => {
					h.waiting--;
					echo();
				});
			} else setTimeout(echo, faultsState.echoMs);
		}
		const receipts = [...s.receipts.values()];
		const done: W.SendDone = {
			dryRun: false,
			message,
			count: receipts.length,
			totals: { queued: receipts.length },
			receipts: receipts.slice(0, 50).map((r) => ({ ...r })),
		};
		if (clientId) sentByClientId.set(clientId, done);
		return c.json(done);
	});
	app.get("/messages/:id/receipts", (c) => {
		const id = param(c);
		const s = sent.get(id);
		if (!s) throw notFound(`no message ${id}`);
		return c.json(
			receiptsOf(s, {
				state: enumParam(c, "state", RECEIPT_STATES),
				cursor: c.req.query("cursor"),
				limit: intParam(c, "limit", 100, 500),
			}),
		);
	});
}
