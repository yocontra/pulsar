import type { TailnetNode } from "../net/tailnet.ts";
import { authorize, sharedRoleAllows } from "../service/authorize.ts";
import type { Principal } from "../service/caller.ts";
import { mayHavePendingPeerReply } from "../service/delivery.ts";
import type { PulsarService } from "../service/index.ts";
import { LIMITS } from "../service/limits.ts";
import { isLocalSubagentId } from "../service/pool.ts";
import {
	delivered,
	writeOfflineReceipt,
	writeReceipt,
} from "../service/util.ts";
import type { Agent, Message, Receipt } from "../types.ts";
import { CLOSED_REQUEST_STATES } from "../types.ts";
import { validImageRefs, withUploadedImagePaths } from "../upload-images.ts";
import { fail } from "./actions.ts";
import { receiptSig } from "./outbox.ts";
import {
	clean,
	type FrameResult,
	fedReceipt,
	RECEIPTS2,
	REPLY_REFS,
	UNKNOWN_RECEIPTS,
	type UpFrame,
} from "./protocol.ts";
import type { Peer } from "./state.ts";

export interface FedReceiveCtx {
	service: PulsarService;
	iv: { peerSendsPerMinute: number };
	machineId: string;
	checkRate(key: string, cap: number, now: number): boolean;
	forwardedUser(as: { login: unknown; node: unknown }): Principal;
	peerHas(machineId: string, feature: string): boolean;
	readyReceipt(peer: string, receipt: Receipt): boolean;
	returnAlias(peer: string, thread: string, sender: string): string;
	sender(id: string, fromName: string): Agent | null;
	subagentTarget(id: string): Promise<Agent | undefined>;
	teamOperator(peer: Peer): string | null;
	teamPeer(node: TailnetNode): boolean;
}

// Deliveries in progress, by receiving machine and message id. A retry that
// arrives during the first attempt waits for it and does not deliver again.
const delivering = new Map<string, Promise<unknown>>();

export async function receiveFrame(
	ctx: FedReceiveCtx,
	peer: Peer,
	f: Extract<UpFrame, { type: "deliver" }>,
	userCapable: boolean,
): Promise<FrameResult> {
	const { store, registry, router, waiters } = ctx.service;
	const team = ctx.teamPeer(peer.node);
	const operator = ctx.teamOperator(peer);
	const m = f.message as Partial<Message> | undefined;
	if (
		!m ||
		typeof m.id !== "string" ||
		typeof m.threadId !== "string" ||
		typeof m.body !== "string" ||
		typeof m.fromId !== "string" ||
		(m.fromId.includes("/") && !isLocalSubagentId(m.fromId)) ||
		!Array.isArray(f.targets) ||
		f.targets.length > LIMITS.maxSendIds
	)
		return fail("bad_request", "malformed delivery");
	if (m.body.length > LIMITS.maxBody)
		return fail("too_large", "body too large");
	const targets = [
		...new Set(
			f.targets.filter(
				(t): t is string =>
					typeof t === "string" && (!t.includes("/") || isLocalSubagentId(t)),
			),
		),
	];

	let sender: Agent;
	const from = f.from;
	if (from?.kind === "user") {
		if (!userCapable)
			return fail(
				"forbidden",
				"only your own nodes send as you; this node is allowed as a peer",
			);
		const user = ctx.forwardedUser(from);
		authorize(user, "send");
		sender = registry.remoteUser(
			peer.machineId,
			from.login,
			clean(String(from.node), 100) || peer.name,
		);
	} else if (from?.kind === "agent") {
		const address = `${peer.machineId}/${m.fromId}`;
		if (team && /^return:[a-f0-9]{64}$/.test(m.fromId))
			sender = ctx.sender(address, "Personal agent")!;
		else if (m.fromId === "cli:operator" && !team)
			sender = {
				...ctx.sender(address, `operator@${peer.name}`)!,
				harness: "cli",
			};
		else {
			const known = peer.fed.has(m.fromId) ? registry.find(address) : undefined;
			if (!known)
				return fail(
					"unknown_sender",
					`${clean(m.fromId, 80)} is not an agent ${peer.name} shares (yet)`,
				);
			sender = known;
		}
	} else return fail("bad_request", "a delivery names its sender");

	if (
		m.imageRefs !== undefined &&
		(from?.kind !== "user" ||
			targets.length !== 1 ||
			!validImageRefs(m.imageRefs))
	)
		return fail("bad_request", "invalid uploaded image references");
	const copy: Message = {
		...(m.imageRefs && { imageRefs: m.imageRefs }),
		id: m.id.slice(0, 100),
		threadId: m.threadId.slice(0, 100),
		fromId: sender.id,
		fromName: sender.name,
		to: String(m.to ?? "").slice(0, 4000),
		body: m.body,
		priority:
			m.priority === "urgent" || m.priority === "fyi" ? m.priority : "normal",
		replyTo: typeof m.replyTo === "string" ? m.replyTo : null,
		expectReply: m.expectReply === true,
		createdAt: Number(m.createdAt) || Date.now(),
	};
	const tracked =
		m.tracked === 1 || m.tracked === 2
			? m.tracked
			: copy.expectReply
				? targets.length === 1
					? 2
					: 1
				: 0;
	if (copy.expectReply && tracked) copy.tracked = tracked;
	const receipts2 = ctx.peerHas(peer.machineId, RECEIPTS2);
	const now = Date.now();
	const already = store.getMessage(copy.id) !== null;
	if (!already) {
		if (copy.imageRefs && from.kind === "user") {
			const images = store.uploadedImages(
				copy.imageRefs,
				from.login,
				targets[0]!,
			);
			if (!images)
				return fail(
					"bad_request",
					"An uploaded image expired or belongs to a different session. Attach it again.",
				);
			copy.body = withUploadedImagePaths(copy.body, images);
			if (copy.body.length > LIMITS.maxBody)
				return fail("too_large", "body with attachments is too large");
		}
		if (
			!ctx.checkRate(`peer:${peer.machineId}`, ctx.iv.peerSendsPerMinute, now)
		)
			return fail(
				"rate_limited",
				`at most ${ctx.iv.peerSendsPerMinute} messages a minute from ${peer.name}`,
			);
		const broadcast = copy.to === "*";
		if (
			!ctx.checkRate(
				broadcast ? `${sender.id}#*` : sender.id,
				broadcast ? LIMITS.broadcastsPerMinute : LIMITS.sendsPerMinute,
				now,
			)
		)
			return fail(
				"rate_limited",
				broadcast
					? `at most ${LIMITS.broadcastsPerMinute} broadcasts a minute`
					: `at most ${LIMITS.sendsPerMinute} messages a minute`,
			);
	}
	if (
		!copy.replyTo &&
		targets.some((id) => {
			const revision = f.targetRevisions?.[id];
			if (!team && revision === undefined && !registry.sharedActor(sender))
				return false;
			const target = registry.get(id);
			return (
				!target ||
				!registry.isShared(target) ||
				((team || revision !== undefined) &&
					revision !== registry.localShared(target))
			);
		})
	)
		return fail("no_recipients", "no eligible recipient");
	// A teammate's agent gets the role that the teammate has in the app.
	if (team && !copy.replyTo) {
		const { sharing } = ctx.service;
		for (const id of targets) {
			const role = sharing.roleFor(
				registry.get(id)!,
				sharing.homeOperator ?? "",
				operator ?? undefined,
			);
			if (!role || !sharedRoleAllows(role, "send"))
				return fail("forbidden", "your role in this session is read-only");
		}
	}
	const wireTargets = [...targets];
	let privateRecipient: string | null = null;
	if (team && !f.replyRefs)
		return fail("forbidden", "Missing recipient reply paths");
	if (copy.replyTo) {
		const recipients = store.receiptIdsWithPrefix(copy.replyTo, sender.id);
		const original = store.getMessage(copy.replyTo);
		if (
			original &&
			team &&
			targets.length === 1 &&
			targets[0] ===
				ctx.returnAlias(peer.machineId, original.threadId, original.fromId)
		) {
			privateRecipient = targets[0];
			targets[0] = original.fromId;
		}
		const receipt = store.receipt(copy.replyTo, sender.id);
		if (
			!original ||
			!recipients.has(sender.id) ||
			store.deliveryRevoked(original.id, sender.id) ||
			(!already &&
				receipt &&
				CLOSED_REQUEST_STATES.has(receipt.state) &&
				!mayHavePendingPeerReply(receipt)) ||
			targets.length !== 1 ||
			targets[0] !== original.fromId
		)
			return fail("forbidden", "invalid reply destination or recipient");
		if (team && !privateRecipient) {
			const localSender = registry.get(original.fromId);
			if (!localSender || !registry.isShared(localSender))
				return fail("forbidden", "invalid reply destination");
		}
		const grant = store.replyGrant(original.id, sender.id);
		if (
			(grant.required && grant.operator !== operator) ||
			(grant.revision !== null && sender.sharedRevision !== grant.revision)
		)
			return fail("forbidden", "The reply path has expired");
		const refs = store.replyRefs(original.id);
		if (team && !refs) return fail("forbidden", "No reply path");
		if (
			refs &&
			(grant.required || ctx.peerHas(peer.machineId, REPLY_REFS)) &&
			(!Object.hasOwn(refs, sender.id) || refs[sender.id] !== f.replyProof)
		)
			return fail("forbidden", "invalid reply proof");
		if (
			!already &&
			store.repliesTo(original.id).some((reply) => reply.fromId === sender.id)
		)
			return fail("conflict", "this recipient already answered the message");
		copy.threadId = original.threadId;
	}
	if (
		f.replyRefs !== undefined &&
		(!f.replyRefs ||
			typeof f.replyRefs !== "object" ||
			wireTargets.some(
				(id) =>
					!Object.hasOwn(f.replyRefs!, id) ||
					typeof f.replyRefs![id] !== "string" ||
					!/^[0-9a-f-]{36}$/.test(f.replyRefs![id]!),
			))
	)
		return fail("bad_request", "invalid reply references");
	const isNew = store.addMessage(copy, {
		originMachine: peer.machineId,
		originOperator: operator,
		receivedAt: now,
		...(f.replyRefs && {
			replyRefs: Object.fromEntries(
				targets.map((id, index) => [id, f.replyRefs![wireTargets[index]!]!]),
			),
		}),
	});
	const stored = store.getMessage(copy.id)!;
	const unknownReceipts = ctx.peerHas(peer.machineId, UNKNOWN_RECEIPTS);
	const wireReceipt = (r: Receipt) =>
		fedReceipt(
			privateRecipient
				? {
						...r,
						agentId: privateRecipient,
						agentName: "Personal agent",
						detail: null,
						result: null,
						via: null,
					}
				: r,
			receipts2,
			unknownReceipts,
		);
	const parent = copy.replyTo ? store.getMessage(copy.replyTo) : null;
	const deliverTo = async (message: Message, ids: string[]) => {
		const receipts: Receipt[] = [];
		const names: string[] = [];
		const aliases = registry.nativeSubagentAliases();
		for (const id of ids) {
			const agent = isLocalSubagentId(id)
				? await ctx.subagentTarget(id)
				: aliases.has(id)
					? undefined
					: registry.get(id);
			if (agent && agent.status !== "gone") {
				receipts.push(await router.deliver(message, sender, agent));
				names.push(agent.name);
				continue;
			}
			const human = registry.human(id);
			if (human) {
				receipts.push(
					writeReceipt(store, message.id, human, "queued", null, null),
				);
				names.push(human.name);
				continue;
			}
			if (parent && parent.fromId === id && !id.startsWith("system:")) {
				const saved = store.loadIdentity(id);
				const offline: Agent = agent ?? {
					...registry.senderOf({ fromId: id, fromName: parent.fromName }),
					id,
					name: saved?.name ?? parent.fromName,
					inbound: saved?.inbound ?? "accept",
					status: "gone",
				};
				receipts.push(writeOfflineReceipt(store, message.id, offline));
				names.push(offline.name);
				continue;
			}
			receipts.push(
				writeReceipt(
					store,
					message.id,
					{ ...ctx.sender(`${ctx.machineId}/${id}`, id)!, id },
					"failed",
					"pool",
					`no live agent ${id} on ${ctx.service.machine}`,
				),
			);
		}
		ctx.service.events.emit("message", { message, recipients: names });
		if (parent) {
			const target = registry.get(parent.fromId);
			waiters.resolveReplies(
				parent.id,
				target
					? registry.deliveredTo(message, target, sender)
					: delivered(message, sender),
			);
		}
		return receipts;
	};
	const key = `${ctx.machineId}\0${copy.id}`;
	const run = <T>(work: () => Promise<T>) => {
		const attempt = work().finally(() => {
			if (delivering.get(key) === attempt) delivering.delete(key);
		});
		delivering.set(key, attempt);
		return attempt;
	};
	const track = (message: Message, ready: Receipt[]) => {
		if (privateRecipient) return;
		store.trackSet({
			messageId: message.id,
			machineId: peer.machineId,
			targets,
			sig: receiptSig(ready),
			until: message.tracked
				? now + ctx.service.deliveries.config.ttlMs + 60_000
				: now + 30 * 60_000,
		});
	};
	if (!isNew) {
		if (
			store.originOf(stored.id) !== peer.machineId ||
			store.originOperator(stored.id) !== operator
		)
			return fail("conflict", `message id ${copy.id} is already taken`);
		// The first attempt stored the message and then possibly stopped before
		// it reached each target (an error, or a daemon restart). Finish the
		// targets that have no receipt, or the sender takes this answer as
		// delivered and they never get the message.
		while (delivering.has(key)) await delivering.get(key)!.catch(() => {});
		const redelivered = await run(async () => {
			const have = new Set(store.receiptsFor(stored.id).map((r) => r.agentId));
			const missing: string[] = [];
			for (const id of targets) {
				if (have.has(id)) continue;
				// A subagent receipt can be under the id of its connected session.
				const agent = isLocalSubagentId(id)
					? await ctx.subagentTarget(id)
					: undefined;
				if (!agent || !have.has(agent.id)) missing.push(id);
			}
			if (missing.length) await deliverTo(stored, missing);
			return missing.length > 0;
		});
		const wanted = new Set(targets);
		const ready = store
			.receiptsFor(stored.id)
			.filter(
				(r) => wanted.has(r.agentId) && ctx.readyReceipt(peer.machineId, r),
			);
		if (
			redelivered ||
			!store.tracked(now).some((t) => t.messageId === stored.id)
		)
			track(stored, ready);
		return { ok: true, duplicate: true, receipts: ready.map(wireReceipt) };
	}

	if (parent) store.markReplied(sender.id, parent.id, now);
	const receipts = await run(() => deliverTo(copy, targets));
	const ready = receipts.filter((r) => ctx.readyReceipt(peer.machineId, r));
	track(copy, ready);
	return { ok: true, receipts: ready.map(wireReceipt) };
}
