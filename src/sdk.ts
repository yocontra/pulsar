import { randomUUID } from "node:crypto";
import { DaemonClient } from "./client.ts";
import type {
	AgentRow,
	AgentsPage,
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
	Hello,
	HitlAnswer,
	HitlPayload,
	HitlRequestInfo,
	HitlStatus,
	LaneCreateParams,
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskInput,
	RoomDetail,
	RoomKind,
	RoomMessageInfo,
	RoomSummary,
	SendRequest,
	SendResponse,
	ServerEvent,
} from "./http/wire.ts";
import { RpcError } from "./rpc.ts";
import type { Message, Priority, PublicAgent, Receipt } from "./types.ts";

export type {
	AgentRow,
	AgentsPage,
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
	Hello,
	HitlAnswer,
	HitlPayload,
	HitlRequestInfo,
	HitlStatus,
	LaneCreateParams,
	LaneDetail,
	LaneSummary,
	LaneTaskInfo,
	LaneTaskInput,
	Message,
	Priority,
	PublicAgent,
	Receipt,
	RoomDetail,
	RoomKind,
	RoomMessageInfo,
	RoomSummary,
	SendRequest,
	SendResponse,
	ServerEvent,
};
export { DaemonClient, RpcError };

export interface PulsarClientOptions {
	/**
	 * Base URL of a Pulsar HTTP daemon (e.g. `http://127.0.0.1:7600` or your Tailscale URL).
	 * When omitted, the client connects to the local Pulsar daemon UNIX/named-pipe socket.
	 */
	baseUrl?: string;
	/** Optional bearer session token for HTTP mode. */
	token?: string;
	/** Optional explicit socket path for local daemon RPC mode. */
	socketPath?: string;
	/** Auto-start the local daemon if not running (RPC mode, default true). */
	autoStart?: boolean;
	/** Custom fetch implementation for HTTP mode (defaults to globalThis.fetch). */
	fetch?: typeof globalThis.fetch;
}

export interface SendMessageInput {
	to: string;
	body: string;
	priority?: Priority;
	expectReply?: boolean;
	/** Socket mode only: the HTTP `/send` route has no such key, so HTTP mode drops it. */
	payload?: HitlPayload;
	/** Room option. Socket mode only; HTTP mode drops it. */
	title?: string;
	/** Room option. Socket mode only; HTTP mode drops it. */
	goal?: string | null;
	/** Room option. Socket mode only; HTTP mode drops it. */
	kind?: RoomKind;
	/** Room option. Socket mode only; HTTP mode drops it. */
	members?: string[];
	/** Room option. Socket mode only; HTTP mode drops it. */
	pinned?: boolean;
}

export interface SdkSendResult {
	dryRun?: boolean;
	message?: Message;
	count?: number;
	delivered?: number;
	total?: number;
	receipts?: unknown[];
	results?: Receipt[];
	[key: string]: unknown;
}

export interface GuardrailRuleInput {
	pattern: string;
	match?: CommandRuleMatch;
	action?: CommandRuleAction;
	reason?: string | null;
}

const RESUME_MIN_MS = 250;
const RESUME_MAX_MS = 10_000;

const SOCKET_EVENTS = [
	"message",
	"agent",
	"attention",
	"room",
	"lane",
	"hitl",
	"guardrails",
];

export class PulsarSdkHttpError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "PulsarSdkHttpError";
		this.status = status;
		this.code = code;
	}
}

/**
 * Typed programmatic SDK for the Pulsar daemon (`import { PulsarClient, connectPulsar } from "pulsar/client"`).
 *
 * Supports both local socket RPC (`DaemonClient`) and HTTP/SSE (`/api/v1/*`).
 */
export class PulsarClient {
	private readonly mode: "rpc" | "http";
	private readonly baseUrl: string;
	private readonly token: string | null;
	private readonly socketPath: string | undefined;
	private readonly autoStart: boolean;
	private readonly fetchFn: typeof globalThis.fetch;
	private daemon: DaemonClient | null = null;
	private connecting: Promise<void> | null = null;
	/** A reconnect for the subscriptions. It never starts a daemon. */
	private resuming: Promise<void> | null = null;
	private resumeTimer: ReturnType<typeof setTimeout> | null = null;
	private resumeDelay = RESUME_MIN_MS;
	private readonly subscribers = new Set<
		(event: { event: string; data: unknown }) => void
	>();
	private tailing: { client: DaemonClient; ready: Promise<unknown> } | null =
		null;
	private readonly sseControllers = new Set<AbortController>();
	private closed = false;

	constructor(opts: PulsarClientOptions = {}) {
		this.mode = opts.baseUrl ? "http" : "rpc";
		this.baseUrl = (opts.baseUrl ?? "").replace(/\/+$/, "");
		this.token = opts.token ?? null;
		this.socketPath = opts.socketPath;
		this.autoStart = opts.autoStart ?? true;
		this.fetchFn = opts.fetch ?? globalThis.fetch;
	}

	/** Connect to the local Pulsar daemon (no-op in HTTP mode). */
	async connect(): Promise<this> {
		if (this.mode === "http") return this;
		if (this.daemon?.connected) return this;
		this.closed = false;
		await this.resuming?.catch(() => {});
		if (this.daemon?.connected) return this;
		this.connecting ??= this.open(this.autoStart).finally(() => {
			this.connecting = null;
		});
		await this.connecting;
		return this;
	}

	private async open(autoStart: boolean): Promise<void> {
		const client = new DaemonClient();
		try {
			await client.connect(autoStart, this.socketPath);
			if (this.closed) throw new Error("This Pulsar client was closed.");
			if (this.subscribers.size) await this.tail(client);
			if (this.closed) throw new Error("This Pulsar client was closed.");
		} catch (e) {
			client.close();
			throw e;
		}
		this.daemon = client;
		this.resumeDelay = RESUME_MIN_MS;
	}

	/** Sends the events of one connection to every subscriber. */
	private async tail(client: DaemonClient): Promise<void> {
		if (this.tailing?.client !== client) {
			for (const event of SOCKET_EVENTS)
				client.on(event, (data) => {
					for (const fn of [...this.subscribers]) fn({ event, data });
				});
			client.onClose(() => {
				if (this.tailing?.client === client) this.tailing = null;
				this.resume();
			});
			this.tailing = { client, ready: client.call("tail", {}) };
		}
		await this.tailing.ready;
	}

	private resume(): void {
		if (this.closed || !this.subscribers.size || this.resumeTimer) return;
		this.resumeTimer = setTimeout(() => {
			this.resumeTimer = null;
			if (this.closed || !this.subscribers.size) return;
			if (this.daemon?.connected || this.connecting) return;
			this.resuming = this.open(false).finally(() => {
				this.resuming = null;
			});
			this.resuming.catch(() => this.resume());
		}, this.resumeDelay);
		this.resumeDelay = Math.min(this.resumeDelay * 2, RESUME_MAX_MS);
	}

	private stopResume(): void {
		if (this.resumeTimer) clearTimeout(this.resumeTimer);
		this.resumeTimer = null;
	}

	/** Close the active socket connection and any open SSE streams. */
	close(): void {
		this.closed = true;
		for (const ac of this.sseControllers) ac.abort();
		this.sseControllers.clear();
		this.subscribers.clear();
		this.stopResume();
		this.daemon?.close();
		this.daemon = null;
	}

	private async rpc(): Promise<DaemonClient> {
		if (this.mode === "http") {
			throw new Error("RPC calls are only available when baseUrl is omitted.");
		}
		if (!this.daemon?.connected) await this.connect();
		return this.daemon!;
	}

	/** Call any raw daemon RPC method when connected over the local socket. */
	async call<T = unknown>(
		method: string,
		params?: unknown,
		timeoutMs = 30_000,
	): Promise<T> {
		const client = await this.rpc();
		return client.call<T>(method, params, timeoutMs);
	}

	private headers(extra?: Record<string, string>): Record<string, string> {
		return {
			"X-Pulsar": "1",
			...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
			...extra,
		};
	}

	private async http<T>(
		path: string,
		init: RequestInit = {},
		signal?: AbortSignal,
	): Promise<T> {
		if (this.mode !== "http") {
			throw new Error("HTTP helper requires baseUrl.");
		}
		const hasBody = init.body !== undefined;
		const res = await this.fetchFn(`${this.baseUrl}/api/v1${path}`, {
			...init,
			signal: signal ?? init.signal,
			headers: {
				...this.headers(hasBody ? { "Content-Type": "application/json" } : {}),
				...(init.headers as Record<string, string> | undefined),
			},
		});
		const text = await res.text();
		let parsed: unknown = null;
		if (text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = text;
			}
		}
		if (!res.ok) {
			const errObj =
				parsed &&
				typeof parsed === "object" &&
				"error" in parsed &&
				parsed.error &&
				typeof parsed.error === "object"
					? (parsed.error as { code?: unknown; message?: unknown })
					: null;
			throw new PulsarSdkHttpError(
				res.status,
				typeof errObj?.code === "string" ? errObj.code : `http_${res.status}`,
				typeof errObj?.message === "string"
					? errObj.message
					: `HTTP ${res.status} calling ${path}`,
			);
		}
		return parsed as T;
	}

	private qs(
		params: Record<string, string | number | boolean | undefined>,
	): string {
		const q = new URLSearchParams();
		for (const [k, v] of Object.entries(params))
			if (v !== undefined && v !== false && v !== "") q.set(k, String(v));
		const s = q.toString();
		return s ? `?${s}` : "";
	}

	private dual<T>(
		httpPath: string | (() => Promise<T>),
		rpcMethod: string,
		rpcParams?: unknown,
		httpBody?: unknown,
		method = "POST",
	): Promise<T> {
		if (this.mode !== "http") return this.call<T>(rpcMethod, rpcParams);
		if (typeof httpPath === "function") return httpPath();
		return this.http<T>(
			httpPath,
			httpBody !== undefined ? { method, body: JSON.stringify(httpBody) } : {},
		);
	}

	async hello(): Promise<Hello> {
		return this.dual<Hello>("/hello", "hello");
	}

	async listAgents(opts?: {
		selector?: string;
		includeGone?: boolean;
	}): Promise<PublicAgent[] | AgentsPage> {
		return this.dual(
			`/agents${this.qs({ selector: opts?.selector, archived: opts?.includeGone ? "include" : undefined })}`,
			"list",
			{
				selector: opts?.selector ?? "*",
				includeGone: opts?.includeGone ?? false,
			},
		);
	}

	async getAgent(idOrAddress: string): Promise<Record<string, unknown>> {
		return this.dual<Record<string, unknown>>(
			`/agents/${encodeURIComponent(idOrAddress)}`,
			"agents.inspect",
			{ agent: idOrAddress },
		);
	}

	async send(input: SendMessageInput): Promise<SdkSendResult> {
		// `/send` has a strict schema: post only the keys it accepts.
		return this.dual<SdkSendResult>("/send", "send", input, {
			to: input.to,
			body: input.body,
			priority: input.priority ?? "normal",
			expectReply: input.expectReply ?? false,
		});
	}

	async inbox(opts?: {
		target?: string;
		limit?: number;
		markRead?: boolean;
		sinceSeq?: number;
	}): Promise<Record<string, unknown>> {
		return this.call<Record<string, unknown>>("inbox", opts ?? {});
	}

	async listRooms(includeArchived = false): Promise<{ items: RoomSummary[] }> {
		return this.dual<{ items: RoomSummary[] }>(
			`/rooms${this.qs({ archived: includeArchived ? "1" : undefined })}`,
			"rooms.list",
			{ includeArchived },
		);
	}

	async getRoom(
		slug: string,
		opts?: { sinceSeq?: number; limit?: number; markRead?: boolean },
	): Promise<RoomDetail> {
		return this.dual<RoomDetail>(
			`/rooms/${encodeURIComponent(slug)}${this.qs({ sinceSeq: opts?.sinceSeq, limit: opts?.limit })}`,
			"rooms.get",
			{ slug, ...opts },
		);
	}

	async createRoom(input: {
		slug: string;
		title?: string;
		goal?: string | null;
		kind?: RoomKind;
		members?: string[];
	}): Promise<RoomDetail> {
		const { room } = await this.dual<{ room: RoomSummary }>(
			"/rooms",
			"rooms.create",
			input,
			input,
		);
		return { ...(await this.getRoom(room.slug, { markRead: false })), room };
	}

	async postRoom(
		slug: string,
		input: {
			body: string;
			priority?: Priority;
			pinned?: boolean;
			replyTo?: string | null;
		},
	): Promise<{ room: RoomSummary; message: RoomMessageInfo }> {
		const posted = await this.dual<{
			message: Message;
			roomMessage: RoomMessageInfo;
		}>(
			`/rooms/${encodeURIComponent(slug)}/messages`,
			"rooms.post",
			{ slug, ...input },
			input,
		);
		const { room } = await this.getRoom(posted.roomMessage.roomSlug, {
			limit: 1,
			markRead: false,
		});
		return {
			...posted,
			message: { ...posted.roomMessage, ...posted.message },
			room,
		};
	}

	async listLanes(includeArchived = false): Promise<{ items: LaneSummary[] }> {
		return this.dual<{ items: LaneSummary[] }>(
			`/lanes${this.qs({ archived: includeArchived ? "1" : undefined })}`,
			"lanes.list",
			{ includeArchived },
		);
	}

	async getLane(slug: string): Promise<LaneDetail> {
		return this.dual<LaneDetail>(
			`/lanes/${encodeURIComponent(slug)}`,
			"lanes.get",
			{
				slug,
			},
		);
	}

	async createLane(input: LaneCreateParams): Promise<LaneDetail> {
		return this.dual<LaneDetail>("/lanes", "lanes.create", input, input);
	}

	async addLaneTasks(
		slug: string,
		tasks: LaneTaskInput[],
	): Promise<LaneDetail> {
		return this.dual<LaneDetail>(
			`/lanes/${encodeURIComponent(slug)}/tasks`,
			"lanes.add_tasks",
			{ slug, tasks },
			{ tasks },
		);
	}

	async claimLaneTask(
		slug: string,
		opts?: { leaseSec?: number },
	): Promise<{ task: LaneTaskInfo | null }> {
		return this.dual<{ task: LaneTaskInfo | null }>(
			`/lanes/${encodeURIComponent(slug)}/claim`,
			"lanes.claim",
			{ slug, ...(opts ?? {}) },
			opts?.leaseSec !== undefined ? { leaseSec: opts.leaseSec } : {},
		);
	}

	async listHitl(opts?: {
		status?: HitlStatus;
		agentId?: string;
		limit?: number;
	}): Promise<{ items: HitlRequestInfo[] }> {
		return this.dual<{ items: HitlRequestInfo[] }>(
			`/hitl${this.qs({ status: opts?.status, agentId: opts?.agentId, limit: opts?.limit })}`,
			"hitl.list",
			opts ?? {},
		);
	}

	async getHitl(id: string): Promise<{ request: HitlRequestInfo }> {
		return this.dual<{ request: HitlRequestInfo }>(
			async () => {
				try {
					return await this.http<{ request: HitlRequestInfo }>(
						`/hitl/${encodeURIComponent(id)}`,
					);
				} catch (e) {
					if (!(e instanceof PulsarSdkHttpError) || e.status !== 404) throw e;
					// An older daemon has no route for one request.
					const { items } = await this.listHitl({ limit: 500 });
					const request = items.find((r) => r.id === id);
					if (request) return { request };
					throw new PulsarSdkHttpError(
						404,
						"not_found",
						`No HITL request ${id}.`,
					);
				}
			},
			"hitl.get",
			{ id },
		);
	}

	async respondHitl(
		id: string,
		body: { choiceIds?: string[]; text?: string; dismiss?: boolean },
	): Promise<{ request: HitlRequestInfo }> {
		if (this.mode !== "http")
			throw new Error("respondHitl requires HTTP mode with operator session.");
		return this.http<{ request: HitlRequestInfo }>(
			`/hitl/${encodeURIComponent(id)}/respond`,
			{ method: "POST", body: JSON.stringify(body) },
		);
	}

	private guardrailPayload(r: CommandRule) {
		return {
			id: r.id,
			pattern: r.pattern,
			match: r.match,
			action: r.action,
			reason: r.reason,
			enabled: r.enabled,
		};
	}

	async listGuardrails(): Promise<{ rules: CommandRule[] }> {
		return this.dual<{ rules: CommandRule[] }>(
			"/settings/guardrails",
			"guardrails.list",
		);
	}

	async addGuardrail(
		input: GuardrailRuleInput,
	): Promise<{ rule: CommandRule }> {
		return this.dual<{ rule: CommandRule }>(
			async () => {
				const existing = (await this.listGuardrails()).rules.map((r) =>
					this.guardrailPayload(r),
				);
				const id = `gr_${randomUUID().slice(0, 8)}`;
				const res = await this.http<{ rules: CommandRule[] }>(
					"/settings/guardrails",
					{
						method: "PUT",
						body: JSON.stringify({
							rules: [
								...existing,
								{
									id,
									pattern: input.pattern,
									match: input.match ?? "prefix",
									action: input.action ?? "confirm",
									reason: input.reason ?? null,
									enabled: true,
								},
							],
						}),
					},
				);
				const created = res.rules.find((r) => r.id === id);
				if (!created)
					throw new Error("Guardrail rule was not returned after save.");
				return { rule: created };
			},
			"guardrails.add",
			input,
		);
	}

	async removeGuardrail(id: string): Promise<{ removed: boolean }> {
		return this.dual<{ removed: boolean }>(
			async () => {
				const existing = (await this.listGuardrails()).rules;
				const next = existing
					.filter((r) => r.id !== id)
					.map((r) => this.guardrailPayload(r));
				await this.http<{ rules: CommandRule[] }>("/settings/guardrails", {
					method: "PUT",
					body: JSON.stringify({ rules: next }),
				});
				return { removed: next.length !== existing.length };
			},
			"guardrails.remove",
			{ id },
		);
	}

	/**
	 * Subscribe to live events: SSE (`/api/v1/events`) in HTTP mode,
	 * or pushed daemon socket frames in RPC mode. The socket sends `message` and
	 * `agent` events only; use HTTP mode for room, lane, HITL and guardrail events.
	 * A socket subscription reconnects by itself after the daemon restarts.
	 */
	async subscribe(
		onEvent: (event: { event: string; data: unknown; id?: string }) => void,
		opts?: { signal?: AbortSignal },
	): Promise<() => void> {
		if (this.mode === "http") {
			const controller = new AbortController();
			this.sseControllers.add(controller);
			const signal = opts?.signal
				? AbortSignal.any([opts.signal, controller.signal])
				: controller.signal;
			const res = await this.fetchFn(`${this.baseUrl}/api/v1/events`, {
				headers: this.headers({ Accept: "text/event-stream" }),
				signal,
			});
			if (!res.ok || !res.body) {
				await res.body?.cancel().catch(() => {});
				this.sseControllers.delete(controller);
				throw new PulsarSdkHttpError(
					res.status || 500,
					"stream_error",
					`Failed to open SSE stream (${res.status})`,
				);
			}
			const MAX_SSE_BUF = 4 * 1024 * 1024;
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			void (async () => {
				let buf = "";
				try {
					while (!signal.aborted) {
						const { done, value } = await reader.read();
						if (done) break;
						buf += decoder
							.decode(value, { stream: true })
							.replaceAll("\r\n", "\n");
						if (buf.length > MAX_SSE_BUF) break;
						for (;;) {
							const split = buf.indexOf("\n\n");
							if (split < 0) break;
							const block = buf.slice(0, split);
							buf = buf.slice(split + 2);
							let ev = "message";
							let id: string | undefined;
							const dataLines: string[] = [];
							for (const line of block.split("\n")) {
								if (!line || line.startsWith(":")) continue;
								if (line.startsWith("event:")) ev = line.slice(6).trim();
								else if (line.startsWith("id:")) id = line.slice(3).trim();
								else if (line.startsWith("data:"))
									dataLines.push(line.slice(5).trimStart());
							}
							if (dataLines.length === 0) continue;
							const rawData = dataLines.join("\n");
							let data: unknown = rawData;
							try {
								data = JSON.parse(rawData);
							} catch {}
							onEvent({ event: ev, data, ...(id ? { id } : {}) });
						}
					}
				} catch {
					// Aborted or closed
				} finally {
					await reader.cancel().catch(() => {});
					try {
						reader.releaseLock();
					} catch {}
					this.sseControllers.delete(controller);
				}
			})();
			return () => {
				this.sseControllers.delete(controller);
				controller.abort();
			};
		}

		const subscriber = (event: { event: string; data: unknown }) =>
			onEvent(event);
		const cleanup = () => {
			this.subscribers.delete(subscriber);
			opts?.signal?.removeEventListener("abort", cleanup);
			if (!this.subscribers.size) this.stopResume();
		};
		if (opts?.signal?.aborted) return cleanup;
		opts?.signal?.addEventListener("abort", cleanup, { once: true });
		try {
			const client = await this.rpc();
			this.subscribers.add(subscriber);
			await this.tail(client);
		} catch (e) {
			cleanup();
			throw e;
		}
		if (opts?.signal?.aborted) cleanup();
		return cleanup;
	}
}

export async function connectPulsar(
	opts: PulsarClientOptions = {},
): Promise<PulsarClient> {
	return new PulsarClient(opts).connect();
}
