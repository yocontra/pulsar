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
	payload?: HitlPayload;
	title?: string;
	goal?: string | null;
	kind?: RoomKind;
	members?: string[];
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
		const client = new DaemonClient();
		await client.connect(this.autoStart, this.socketPath);
		this.daemon = client;
		return this;
	}

	/** Close the active socket connection and any open SSE streams. */
	close(): void {
		this.closed = true;
		for (const ac of this.sseControllers) ac.abort();
		this.sseControllers.clear();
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

	async hello(): Promise<Hello> {
		if (this.mode === "http") return this.http<Hello>("/hello");
		return this.call<Hello>("hello");
	}

	async listAgents(opts?: {
		selector?: string;
		includeGone?: boolean;
	}): Promise<PublicAgent[] | AgentsPage> {
		if (this.mode === "http") {
			const q = new URLSearchParams();
			if (opts?.selector) q.set("selector", opts.selector);
			if (opts?.includeGone) q.set("archived", "1");
			const suffix = q.toString() ? `?${q.toString()}` : "";
			return this.http<AgentsPage>(`/agents${suffix}`);
		}
		return this.call<PublicAgent[]>("list", {
			selector: opts?.selector ?? "*",
			includeGone: opts?.includeGone ?? false,
		});
	}

	async getAgent(idOrAddress: string): Promise<Record<string, unknown>> {
		if (this.mode === "http") {
			return this.http<Record<string, unknown>>(
				`/agents/${encodeURIComponent(idOrAddress)}`,
			);
		}
		return this.call<Record<string, unknown>>("agents.inspect", {
			agent: idOrAddress,
		});
	}

	async send(input: SendMessageInput): Promise<SdkSendResult> {
		if (this.mode === "http") {
			return this.http<SdkSendResult>("/send", {
				method: "POST",
				body: JSON.stringify({
					...input,
					priority: input.priority ?? "normal",
					expectReply: input.expectReply ?? false,
				}),
			});
		}
		return this.call<SdkSendResult>("send", input);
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
		if (this.mode === "http") {
			const suffix = includeArchived ? "?archived=1" : "";
			return this.http<{ items: RoomSummary[] }>(`/rooms${suffix}`);
		}
		return this.call<{ items: RoomSummary[] }>("rooms.list", {
			includeArchived,
		});
	}

	async getRoom(
		slug: string,
		opts?: { sinceSeq?: number; limit?: number; markRead?: boolean },
	): Promise<RoomDetail> {
		if (this.mode === "http") {
			const q = new URLSearchParams();
			if (opts?.sinceSeq !== undefined)
				q.set("sinceSeq", String(opts.sinceSeq));
			if (opts?.limit !== undefined) q.set("limit", String(opts.limit));
			const suffix = q.toString() ? `?${q.toString()}` : "";
			return this.http<RoomDetail>(
				`/rooms/${encodeURIComponent(slug)}${suffix}`,
			);
		}
		return this.call<RoomDetail>("rooms.get", { slug, ...opts });
	}

	async createRoom(input: {
		slug: string;
		title?: string;
		goal?: string | null;
		kind?: RoomKind;
		members?: string[];
	}): Promise<RoomDetail> {
		if (this.mode === "http") {
			return this.http<RoomDetail>("/rooms", {
				method: "POST",
				body: JSON.stringify(input),
			});
		}
		return this.call<RoomDetail>("rooms.create", input);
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
		if (this.mode === "http") {
			return this.http<{ room: RoomSummary; message: RoomMessageInfo }>(
				`/rooms/${encodeURIComponent(slug)}/messages`,
				{
					method: "POST",
					body: JSON.stringify(input),
				},
			);
		}
		return this.call<{ room: RoomSummary; message: RoomMessageInfo }>(
			"rooms.post",
			{ slug, ...input },
		);
	}

	async listLanes(includeArchived = false): Promise<{ items: LaneSummary[] }> {
		if (this.mode === "http") {
			const suffix = includeArchived ? "?archived=1" : "";
			return this.http<{ items: LaneSummary[] }>(`/lanes${suffix}`);
		}
		return this.call<{ items: LaneSummary[] }>("lanes.list", {
			includeArchived,
		});
	}

	async getLane(slug: string): Promise<LaneDetail> {
		if (this.mode === "http") {
			return this.http<LaneDetail>(`/lanes/${encodeURIComponent(slug)}`);
		}
		return this.call<LaneDetail>("lanes.get", { slug });
	}

	async createLane(input: LaneCreateParams): Promise<LaneDetail> {
		if (this.mode === "http") {
			return this.http<LaneDetail>("/lanes", {
				method: "POST",
				body: JSON.stringify(input),
			});
		}
		return this.call<LaneDetail>("lanes.create", input);
	}

	async addLaneTasks(
		slug: string,
		tasks: LaneTaskInput[],
	): Promise<LaneDetail> {
		if (this.mode === "http") {
			return this.http<LaneDetail>(`/lanes/${encodeURIComponent(slug)}/tasks`, {
				method: "POST",
				body: JSON.stringify({ tasks }),
			});
		}
		return this.call<LaneDetail>("lanes.add_tasks", { slug, tasks });
	}

	async claimLaneTask(
		slug: string,
		opts?: { leaseSec?: number },
	): Promise<{ task: LaneTaskInfo | null }> {
		if (this.mode === "http") {
			return this.http<{ task: LaneTaskInfo | null }>(
				`/lanes/${encodeURIComponent(slug)}/claim`,
				{
					method: "POST",
					body: JSON.stringify({
						...(opts?.leaseSec !== undefined
							? { leaseSec: opts.leaseSec }
							: {}),
					}),
				},
			);
		}
		return this.call<{ task: LaneTaskInfo | null }>("lanes.claim", {
			slug,
			...(opts ?? {}),
		});
	}

	async listHitl(opts?: {
		status?: HitlStatus;
		agentId?: string;
		limit?: number;
	}): Promise<{ items: HitlRequestInfo[] }> {
		if (this.mode === "http") {
			const q = new URLSearchParams();
			if (opts?.status) q.set("status", opts.status);
			if (opts?.agentId) q.set("agentId", opts.agentId);
			const suffix = q.toString() ? `?${q.toString()}` : "";
			return this.http<{ items: HitlRequestInfo[] }>(`/hitl${suffix}`);
		}
		return this.call<{ items: HitlRequestInfo[] }>("hitl.list", opts ?? {});
	}

	async getHitl(id: string): Promise<{ request: HitlRequestInfo }> {
		if (this.mode === "http") {
			const list = await this.listHitl();
			const hit = list.items.find((r) => r.id === id);
			if (!hit) {
				throw new PulsarSdkHttpError(
					404,
					"not_found",
					`No HITL request ${id}.`,
				);
			}
			return { request: hit };
		}
		return this.call<{ request: HitlRequestInfo }>("hitl.get", { id });
	}

	async respondHitl(
		id: string,
		body: { choiceIds?: string[]; text?: string; dismiss?: boolean },
	): Promise<{ request: HitlRequestInfo }> {
		if (this.mode !== "http") {
			throw new Error("respondHitl requires HTTP mode with operator session.");
		}
		return this.http<{ request: HitlRequestInfo }>(
			`/hitl/${encodeURIComponent(id)}/respond`,
			{
				method: "POST",
				body: JSON.stringify(body),
			},
		);
	}

	async listGuardrails(): Promise<{ rules: CommandRule[] }> {
		if (this.mode === "http") {
			return this.http<{ rules: CommandRule[] }>("/settings/guardrails");
		}
		return this.call<{ rules: CommandRule[] }>("guardrails.list");
	}

	async addGuardrail(
		input: GuardrailRuleInput,
	): Promise<{ rule: CommandRule }> {
		if (this.mode === "http") {
			const existing = (await this.listGuardrails()).rules.map((r) => ({
				id: r.id,
				pattern: r.pattern,
				match: r.match,
				action: r.action,
				reason: r.reason,
				enabled: r.enabled,
			}));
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
			if (!created) {
				throw new Error("Guardrail rule was not returned after save.");
			}
			return { rule: created };
		}
		return this.call<{ rule: CommandRule }>("guardrails.add", input);
	}

	async removeGuardrail(id: string): Promise<{ removed: boolean }> {
		if (this.mode === "http") {
			const existing = (await this.listGuardrails()).rules;
			const next = existing
				.filter((r) => r.id !== id)
				.map((r) => ({
					id: r.id,
					pattern: r.pattern,
					match: r.match,
					action: r.action,
					reason: r.reason,
					enabled: r.enabled,
				}));
			await this.http<{ rules: CommandRule[] }>("/settings/guardrails", {
				method: "PUT",
				body: JSON.stringify({ rules: next }),
			});
			return { removed: next.length !== existing.length };
		}
		return this.call<{ removed: boolean }>("guardrails.remove", { id });
	}

	/**
	 * Subscribe to live events: SSE (`/api/v1/events`) in HTTP mode,
	 * or pushed daemon socket frames in RPC mode.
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

		const client = await this.rpc();
		let active = true;
		const disposers: Array<() => void> = [];
		const events = [
			"message",
			"agent",
			"attention",
			"room",
			"lane",
			"hitl",
			"guardrails",
		];
		const cleanup = () => {
			if (!active) return;
			active = false;
			for (const off of disposers.splice(0)) off();
		};
		for (const event of events) {
			const fn = (data: unknown) => {
				if (active && !this.closed) onEvent({ event, data });
			};
			client.on(event, fn);
			disposers.push(() => client.off(event, fn));
		}
		if (opts?.signal) {
			if (opts.signal.aborted) {
				cleanup();
				return cleanup;
			}
			opts.signal.addEventListener("abort", cleanup, { once: true });
			disposers.push(() => opts.signal?.removeEventListener("abort", cleanup));
		}
		await client.call("tail", {}).catch(() => {});
		return cleanup;
	}
}

export async function connectPulsar(
	opts: PulsarClientOptions = {},
): Promise<PulsarClient> {
	return new PulsarClient(opts).connect();
}
