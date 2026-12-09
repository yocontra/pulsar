import { randomUUID } from "node:crypto";
import { CodexRpcError, codexRpc } from "./codex-rpc.ts";
import { CODEX_THREAD_ID } from "./codex-spawn.ts";
import type { DeliveryResult, ProviderDelivery } from "./types.ts";

const QUEUE = "codex-queue";
const START = "codex-queue-start";
const CONSUMED = "codex-queue-consumed";
const RECEIPT = "Codex accepted the message. A new turn is not yet confirmed.";

type Rpc = (calls: Array<[string, unknown]>) => Promise<unknown[]>;
type Queued = { id?: string; clientUserMessageId?: string };
type RecentTurn = { items?: Array<{ type?: string; clientId?: string }> };

const realRpc: Rpc = (calls) => codexRpc(calls, { experimental: true });

const submits = new Map<string, Promise<DeliveryResult>>();

/** Put the message in Codex's queue, then ask it to atomically start that item if idle. */
export async function wakeCodexQueue(
	threadId: string | null,
	text: string,
	child: boolean,
	rpc: Rpc = realRpc,
	reserve?: (identity: ProviderDelivery | null) => boolean,
): Promise<DeliveryResult> {
	if (!threadId || !CODEX_THREAD_ID.test(threadId))
		return refused("Codex has no exact thread ID.");
	const send = () => submit(threadId, text, child, rpc, reserve);
	const pending = (submits.get(threadId) ?? Promise.resolve()).then(send, send);
	submits.set(threadId, pending);
	try {
		return await pending;
	} finally {
		if (submits.get(threadId) === pending) submits.delete(threadId);
	}
}

const queued: DeliveryResult = { ok: true, via: QUEUE, detail: RECEIPT };
const started: DeliveryResult = { ok: true, via: START };

function refused(detail: string): DeliveryResult {
	return { ok: false, via: QUEUE, detail };
}

async function submit(
	threadId: string,
	text: string,
	child: boolean,
	rpc: Rpc,
	reserve?: (identity: ProviderDelivery | null) => boolean,
): Promise<DeliveryResult> {
	const call = async <T>(
		method: string,
		fields: Record<string, unknown>,
	): Promise<T> => (await rpc([[method, { threadId, ...fields }]]))[0] as T;

	let unloaded = false;
	let active = false;
	try {
		const read = await call<{
			thread?: {
				id?: string;
				parentThreadId?: string | null;
				canAcceptDirectInput?: boolean;
				status?: { type?: string };
			};
		}>("thread/read", { includeTurns: false });
		const thread = read?.thread;
		const status = thread?.status?.type;
		unloaded = !child && status === "notLoaded";
		if (
			thread?.id !== threadId ||
			!!thread.parentThreadId !== child ||
			(child && thread.canAcceptDirectInput !== true) ||
			thread.canAcceptDirectInput === false ||
			(!unloaded && status !== "active" && status !== "idle")
		)
			return refused(
				"This Codex thread is not loaded or does not accept direct input.",
			);
		active = status === "active";
	} catch (error) {
		return refused((error as Error).message);
	}

	const clientUserMessageId = randomUUID();
	const identity = { threadId, inputId: clientUserMessageId };
	if (reserve && !reserve(identity))
		return {
			...refused("This submission already has a provider receipt."),
			uncertain: true,
		};
	const consumed = async (): Promise<DeliveryResult | null> => {
		const at = await codexInputPosition(identity, rpc, 2);
		if (at === 0) return { ...started, confirmed: true };
		if (at > 0) return { ok: true, via: CONSUMED, confirmed: true };
		return null;
	};

	let item: Queued | undefined;
	try {
		const result = await call<{ queuedSubmission?: Queued }>(
			"thread/queue/add",
			{
				clientUserMessageId,
				input: [{ type: "text", text, text_elements: [] }],
			},
		);
		item = result?.queuedSubmission;
	} catch (error) {
		// These refusals occur before the server adds anything. A lost reply
		// or an internal error needs positive evidence before we can retry.
		if (
			error instanceof CodexRpcError &&
			[-32600, -32601, -32602].includes(error.code)
		) {
			reserve?.(null);
			return refused(error.message);
		}
	}
	const confirmed =
		item?.id && item.clientUserMessageId === clientUserMessageId;
	const list = await call<{ data?: Queued[] }>("thread/queue/list", {
		limit: confirmed ? 1 : 20,
	}).catch(() => null);
	const head = list?.data?.[0];
	if (!confirmed)
		item = list?.data?.find(
			(candidate) =>
				candidate.clientUserMessageId === clientUserMessageId && candidate.id,
		);
	if (!item?.id) {
		return (
			(await consumed()) ?? {
				...refused("Codex did not confirm whether it accepted the message."),
				uncertain: true,
			}
		);
	}
	// Historically the CLI's --resume resumed a saved root after queueing.
	// Use the same exact ID, with no settings or history overrides.
	const resume: [string, unknown][] = unloaded
		? [["thread/resume", { threadId, excludeTurns: true }]]
		: [];
	if (active || head?.id !== item.id) {
		if (unloaded) await rpc(resume).catch(() => null);
		return (await consumed()) ?? queued;
	}

	try {
		const results = await rpc([
			...resume,
			[
				"thread/queue/start",
				{
					threadId,
					queuedSubmissionId: item.id,
				},
			],
		]);
		const result = results.at(-1) as
			| { turn?: { id?: string; status?: string } }
			| undefined;
		if (result?.turn?.id && result.turn.status === "inProgress") return started;
	} catch {}
	// The app server can start the head automatically, including on resume.
	// Confirm exact consumption if the explicit start misses it.
	return (await consumed()) ?? queued;
}

/** Read only. Absence of the exact provider ID is never grounds to resend it. */
export async function codexInputPosition(
	{ threadId, inputId }: ProviderDelivery,
	rpc: Rpc = realRpc,
	limit = 20,
): Promise<number> {
	if (!CODEX_THREAD_ID.test(threadId) || !CODEX_THREAD_ID.test(inputId))
		return -1;
	try {
		const [raw] = await rpc([
			["thread/turns/list", { threadId, limit, itemsView: "full" }],
		]);
		for (const turn of (raw as { data?: RecentTurn[] })?.data ?? []) {
			const at =
				turn.items
					?.filter((item) => item.type === "userMessage")
					.findIndex((item) => item.clientId === inputId) ?? -1;
			if (at >= 0) return at;
		}
	} catch {
		// A reconnect or an unavailable app server supplies no evidence.
	}
	return -1;
}
