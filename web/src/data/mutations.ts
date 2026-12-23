import { type QueryClient, useMutation } from "@tanstack/react-query";
import { api, hasSessionToken, ProveCancelled } from "../api/client.ts";
import type {
	AgentRow,
	Approval,
	ApprovalDecision,
	DecideResponse,
	InteractionAnswer,
	PasskeyList,
	SendRequest,
	SendResult,
	StopResult,
	SubagentRow,
	TranscriptEvent,
	UserSessionInfo,
} from "../api/types.ts";
import { noteSent } from "../lib/sent.ts";
import { keys } from "./keys.ts";
import { patchAgentRows } from "./live.ts";
import {
	isLocal,
	LOCAL_PREFIX,
	LOCAL_TTL_MS,
	reconcileLocal,
	type TranscriptData,
} from "./patch.ts";
import {
	localBaseline,
	localSend,
	setLocalBaseline,
	setLocalSend,
	setStopping,
} from "./pending.ts";
import { queryClient } from "./runtime.ts";

type Snapshot = [readonly unknown[], unknown][];

export function snapshot(
	client: QueryClient,
	match: (key: readonly unknown[]) => boolean,
): Snapshot {
	return client
		.getQueryCache()
		.getAll()
		.filter((q) => match(q.queryKey))
		.map((q) => [q.queryKey, q.state.data]);
}

export function restore(client: QueryClient, snap: Snapshot | undefined) {
	for (const [key, data] of snap ?? []) client.setQueryData(key, data);
}

export function newClientId(now = Date.now()): string {
	const b = new Uint8Array(6);
	crypto.getRandomValues(b);
	const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
	return `c_${now.toString(36)}${hex}`;
}

export const localId = (clientId: string) => `${LOCAL_PREFIX}${clientId}`;

function localLine(
	text: string,
	clientId: string,
	now = Date.now(),
): TranscriptEvent {
	const proven = hasSessionToken();
	return {
		id: localId(clientId),
		ts: now,
		role: proven ? "user" : "peer",
		kind: "text",
		text,
		from: "you",
		pulsar: { sender: proven ? "operator" : "app" },
	};
}

const queues = new Map<string, Promise<unknown>>();
export const QUEUE_WAIT_MS = 15_000;

function inOrder<T>(agentId: string | undefined, run: () => Promise<T>) {
	if (!agentId) return run();
	const prev = queues.get(agentId) ?? Promise.resolve();
	const waited = Promise.race([
		prev.catch(() => {}),
		new Promise((ok) => setTimeout(ok, QUEUE_WAIT_MS)),
	]);
	const next = waited.then(run);
	queues.set(agentId, next);
	void next
		.catch(() => {})
		.finally(() => {
			if (queues.get(agentId) === next) queues.delete(agentId);
		});
	return next;
}

interface SendVars {
	transport?: (req: SendRequest) => Promise<SendResult>;
	queueExpected?: boolean;
	req: SendRequest;
	agentId?: string;
	settledDraft?: () => void;
}

export async function sendWithRollback(
	client: QueryClient,
	vars: SendVars,
	send: (r: SendRequest) => Promise<SendResult> = vars.transport ??
		((r) => api.send(r)),
): Promise<SendResult> {
	const req: SendRequest = vars.req.dryRun
		? vars.req
		: { ...vars.req, clientId: vars.req.clientId ?? newClientId() };
	const key = vars.agentId ? keys.transcript(vars.agentId) : null;
	const id = req.clientId && !req.dryRun ? localId(req.clientId) : null;
	const held = key ? client.getQueryData<TranscriptData>(key) : undefined;
	const showLine =
		key !== null &&
		id !== null &&
		!!req.body &&
		!req.viaParent &&
		!vars.queueExpected &&
		held !== undefined &&
		held.available !== false;
	// Draft ownership starts immediately. Only publish a local line after the
	// receipt confirms delivery, or to offer retry after a transport error.
	const line = showLine ? localLine(req.body!, req.clientId!) : null;
	const setLine = (next: TranscriptEvent | null) => {
		if (!key || !line) return;
		client.setQueryData<TranscriptData>(key, (d) => {
			if (!d) return d;
			const events = d.events.filter((e) => e.id !== id);
			if (next) events.push(next);
			else if (events.length === d.events.length) return d;
			return { ...d, events: reconcileLocal(events) };
		});
	};
	const state = (s: "sending" | "sent" | "failed", error?: string) => {
		if (!showLine || !id) return;
		setLocalSend(id, {
			state: s,
			...(error ? { error } : {}),
			retry: () =>
				void sendWithRollback(client, { ...vars, req }, send).catch(() => {}),
			discard: () => {
				setLine(null);
				setLocalBaseline(id, null);
				setLocalSend(id, null);
				vars.settledDraft?.();
			},
		});
	};
	if (line && id) {
		if (localSend(id)) setLine(null);
		state("sending");
		if (!localBaseline(id))
			setLocalBaseline(
				id,
				new Set(
					(held?.events ?? []).filter((e) => !isLocal(e)).map((e) => e.id),
				),
			);
	}
	const drop = () => {
		setLine(null);
		if (id) {
			setLocalSend(id, null);
			setLocalBaseline(id, null);
		}
	};
	try {
		const r = await inOrder(
			!req.dryRun && !vars.transport ? vars.agentId : undefined,
			() => send(req),
		);
		if (r.localQueued) {
			drop();
			vars.settledDraft?.();
			return r;
		}
		if (r.reconfirm || r.drift || !r.messageId) {
			drop();
			return r;
		}
		noteSent(r.messageId);
		vars.settledDraft?.();
		// "sent" can still mean waiting for idle or steering.
		const c = r.counts;
		if (vars.agentId && (vars.queueExpected || c.queued || c.held || c.sent)) {
			drop();
			void client.invalidateQueries({ queryKey: keys.queue(vars.agentId) });
		} else if (
			line &&
			id &&
			(c.delivered || c.read || c.replied || c.acked || c.done)
		) {
			state("sent");
			setLine({ ...line, pulsar: { ...line.pulsar!, messageId: r.messageId } });
			setTimeout(() => {
				if (localSend(id)?.state === "sent") setLocalSend(id, null);
				setLocalBaseline(id, null);
			}, LOCAL_TTL_MS + 1000);
		} else drop();
		return r;
	} catch (e) {
		if (e instanceof ProveCancelled) drop();
		else {
			state(
				"failed",
				e instanceof Error && e.message ? e.message : "Couldn't send",
			);
			setLine(line);
		}
		throw e;
	}
}

export const sendMessage = (vars: SendVars) =>
	sendWithRollback(queryClient, vars);

export async function stopConfirmed(
	client: QueryClient,
	agent: AgentRow | SubagentRow,
	stop: (id: string) => Promise<StopResult> = (id) => api.stop(id),
	now = () => Date.now(),
): Promise<StopResult> {
	setStopping(agent.id, true);
	try {
		const r = await stop(agent.id);
		if (r.result === "interrupted" && !("parentId" in agent)) {
			const cur = client.getQueryData<AgentRow>(keys.agent(agent.id)) ?? agent;
			if (
				(cur.state === "busy" || cur.state === "needs-you") &&
				cur.state === agent.state &&
				cur.stateSince === agent.stateSince &&
				cur.needsYou?.since === agent.needsYou?.since &&
				cur.sessionId === agent.sessionId &&
				cur.pid === agent.pid
			)
				patchAgentRows(client, {
					...cur,
					status: "idle",
					state: "idle",
					stateSince: now(),
					needsYou: null,
				});
		}
		return r;
	} finally {
		setStopping(agent.id, false);
		if ("parentId" in agent) {
			void client.invalidateQueries({ queryKey: keys.subagent(agent.id) });
			void client.invalidateQueries({
				queryKey: keys.subagents(agent.parentId),
			});
		} else void client.invalidateQueries({ queryKey: keys.agent(agent.id) });
	}
}

export const stopAgentTurn = (agent: AgentRow | SubagentRow) =>
	stopConfirmed(queryClient, agent);

interface DecideVars {
	requestId: string;
	decision: ApprovalDecision;
	note?: string;
	answer?: InteractionAnswer;
	card?: Pick<Approval, "inputHash" | "sessionRules">;
	onStep?: (step: "prove" | "sign" | "send") => void;
}

export async function decideConfirmed(
	client: QueryClient,
	vars: DecideVars,
	sign?: typeof import("./passkey.ts").signAndDecide,
): Promise<DecideResponse> {
	const signAndDecide = sign ?? (await import("./passkey.ts")).signAndDecide;
	try {
		const { requestId, decision, ...opts } = vars;
		const r = await signAndDecide(requestId, decision, opts);
		const approval = client.setQueryData<Approval>(
			keys.approval(requestId),
			(previous) =>
				r.approval.state === "awaiting-provider" &&
				previous &&
				previous.state !== "pending" &&
				previous.state !== "awaiting-provider"
					? previous
					: r.approval,
		);
		return { ...r, approval: approval ?? r.approval };
	} finally {
		void client.invalidateQueries({ queryKey: keys.attention() });
	}
}

export const decide = (
	vars: DecideVars,
	sign?: typeof import("./passkey.ts").signAndDecide,
) => decideConfirmed(queryClient, vars, sign);

function useOptimisticRemove<T>(
	key: readonly unknown[],
	filter: (data: T | undefined, id: string) => T | undefined,
	remove: (id: string) => Promise<unknown>,
) {
	return useMutation(
		{
			mutationFn: async (id: string) => {
				const snap = snapshot(queryClient, (k) => k[0] === key[0]);
				queryClient.setQueryData<T>(key, (d) => filter(d, id));
				try {
					return await remove(id);
				} catch (e) {
					restore(queryClient, snap);
					throw e;
				} finally {
					void queryClient.invalidateQueries({ queryKey: key });
				}
			},
		},
		queryClient,
	);
}

export function useRevokeSession() {
	return useOptimisticRemove<{ sessions: UserSessionInfo[] }>(
		keys.sessions(),
		(d, id) => d && { sessions: d.sessions.filter((s) => s.id !== id) },
		(id) => api.revokeSession(id),
	);
}

export function useRemovePasskey() {
	return useOptimisticRemove<PasskeyList>(
		keys.passkeys(),
		(d, id) => d && { ...d, items: d.items.filter((p) => p.id !== id) },
		(id) => api.removePasskey(id),
	);
}
