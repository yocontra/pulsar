/**
 * Browser-safe HTTP & SSE client for Pulsar (`import { PulsarBrowserClient } from "pulsar/browser"`).
 *
 * Contains zero Node built-ins so standalone UIs (e.g. Three.js / Vite 3D office plugins)
 * can import it directly in browser bundles.
 */

export interface PulsarBrowserClientOptions {
	baseUrl?: string;
	token?: string | null;
	fetch?: typeof globalThis.fetch;
}

/** The body of `PUT /api/v1/subscriptions/:id`. */
export interface PulsarSubscription {
	expanded?: string[];
	window?: {
		group: "machines" | "projects";
		filter?: string;
		sort?: "needs" | "busy" | "recent" | "name";
	} | null;
	session?: string | null;
	subagents?: string[];
	query?: string | null;
	results?: {
		selector: string;
		sort?: "attention" | "recent" | "name" | "busy";
		offset?: number;
		limit?: number;
	} | null;
	receipts?: string[];
	queue?: string[];
	git?: string[];
	changes?: { agent: string; mode: "worktree" | "base" } | null;
}

export interface PulsarPluginListing {
	id: string;
	name: string;
	version?: string;
	description?: string;
	ui: {
		path: string;
		isRoot: boolean;
		title?: string;
		icon?: string;
	} | null;
	apiPath: string | null;
	eventsPath: string;
}

const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 30_000;

export class PulsarBrowserError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "PulsarBrowserError";
		this.status = status;
		this.code = code;
	}
}

export class PulsarBrowserClient {
	private readonly baseUrl: string;
	private token: string | null;
	private readonly fetchFn: typeof globalThis.fetch;
	private channel: BroadcastChannel | null = null;

	constructor(opts: PulsarBrowserClientOptions = {}) {
		this.baseUrl = (opts.baseUrl ?? "").replace(/\/+$/, "");
		this.token = opts.token ?? null;
		this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
		if (typeof BroadcastChannel !== "undefined" && !opts.baseUrl) {
			try {
				const ch = new BroadcastChannel("pulsar.session");
				this.channel = ch;
				ch.onmessage = (ev) => {
					const data = ev.data as {
						type?: string;
						token?: string | null;
					} | null;
					if (data?.type === "token" && typeof data.token === "string") {
						this.token = data.token;
					} else if (data?.type === "clear") {
						this.token = null;
					}
				};
				ch.postMessage({ type: "request" });
			} catch {
				// Ignore restricted BroadcastChannel environments.
			}
		}
	}

	setToken(token: string | null): void {
		this.token = token;
	}

	close(): void {
		this.channel?.close();
		this.channel = null;
	}

	private headers(extra?: Record<string, string>): Record<string, string> {
		return {
			"X-Pulsar": "1",
			...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
			...extra,
		};
	}

	async request(path: string, init: RequestInit = {}): Promise<Response> {
		const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
		const hasBody = init.body !== undefined;
		const merged = new Headers(init.headers);
		merged.set("X-Pulsar", "1");
		if (this.token && !merged.has("Authorization")) {
			merged.set("Authorization", `Bearer ${this.token}`);
		}
		if (hasBody && !merged.has("Content-Type")) {
			merged.set("Content-Type", "application/json");
		}
		return this.fetchFn(url, { ...init, headers: merged });
	}

	async json<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
		const res = await this.request(path, init);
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
			throw new PulsarBrowserError(
				res.status,
				typeof errObj?.code === "string" ? errObj.code : `http_${res.status}`,
				typeof errObj?.message === "string"
					? errObj.message
					: `HTTP ${res.status} calling ${path}`,
			);
		}
		return parsed as T;
	}

	hello<T = Record<string, unknown>>(): Promise<T> {
		return this.json<T>("/api/v1/hello");
	}

	listAgents<T = Record<string, unknown>>(params?: {
		selector?: string;
		archived?: "exclude" | "include" | "only";
		limit?: number;
	}): Promise<T> {
		const q = new URLSearchParams();
		if (params?.selector) q.set("selector", params.selector);
		if (params?.archived) q.set("archived", params.archived);
		if (params?.limit) q.set("limit", String(params.limit));
		const suffix = q.toString() ? `?${q.toString()}` : "";
		return this.json<T>(`/api/v1/agents${suffix}`);
	}

	send<T = Record<string, unknown>>(input: {
		to: string;
		body: string;
		priority?: "urgent" | "normal" | "fyi";
		expectReply?: boolean;
	}): Promise<T> {
		return this.json<T>("/api/v1/send", {
			method: "POST",
			body: JSON.stringify({
				to: input.to,
				body: input.body,
				priority: input.priority ?? "normal",
				expectReply: input.expectReply ?? false,
			}),
		});
	}

	listPlugins(): Promise<{
		rootUi: string | null;
		items: PulsarPluginListing[];
	}> {
		return this.json("/api/v1/plugins");
	}

	pluginJson<T = unknown>(
		pluginId: string,
		path: string,
		init: RequestInit = {},
	): Promise<T> {
		const rel = path.startsWith("/") ? path : `/${path}`;
		return this.json<T>(
			`/api/plugins/${encodeURIComponent(pluginId)}${rel}`,
			init,
		);
	}

	/**
	 * Opens `/api/v1/events` and automatically calls `PUT /api/v1/subscriptions/:streamId`
	 * once the server reports the stream id.
	 */
	subscribe(
		subscription: PulsarSubscription,
		onEvent: (event: string, data: unknown) => void,
		opts?: { onError?: (err: unknown) => void },
	): () => void {
		let streamId: string | null = null;
		return this.stream(
			"/api/v1/events",
			(name, parsed) => {
				if (
					(name === "ready" || name === "stream") &&
					parsed &&
					typeof parsed === "object"
				) {
					const id =
						(parsed as { streamId?: unknown; id?: unknown }).streamId ??
						(parsed as { id?: unknown }).id;
					if (typeof id === "string" && id !== streamId) {
						streamId = id;
						void this.json(
							`/api/v1/subscriptions/${encodeURIComponent(id)}?ifOpen=1`,
							{
								method: "PUT",
								body: JSON.stringify({
									expanded: [],
									window: null,
									session: null,
									query: null,
									results: null,
									receipts: [],
									changes: null,
									...subscription,
								}),
							},
						).catch((e) => opts?.onError?.(e));
					}
				}
				onEvent(name, parsed);
			},
			opts?.onError,
		);
	}

	/** Subscribe to a plugin's SSE stream at `/api/plugins/<id>/events`. */
	subscribePlugin(
		pluginId: string,
		onEvent: (event: string, data: unknown) => void,
		opts?: { onError?: (err: unknown) => void },
	): () => void {
		// EventSource cannot report an event whose name it does not know.
		return this.stream(
			`/api/plugins/${encodeURIComponent(pluginId)}/events`,
			onEvent,
			opts?.onError,
		);
	}

	/**
	 * Reads an SSE stream and opens it again when it ends. `onError` gets each
	 * failure. A refusal that a retry cannot change ends the stream.
	 */
	private stream(
		path: string,
		onEvent: (event: string, data: unknown) => void,
		onError?: (err: unknown) => void,
	): () => void {
		const ac = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let lastId: string | null = null;
		let delay = RETRY_MIN_MS;

		const read = async () => {
			const res = await this.request(path, {
				headers: {
					Accept: "text/event-stream",
					...(lastId ? { "Last-Event-ID": lastId } : {}),
				},
				signal: ac.signal,
			});
			if (!res.ok || !res.body)
				throw new PulsarBrowserError(
					res.status,
					"sse_failed",
					"SSE stream failed",
				);
			const reader = res.body.getReader();
			const dec = new TextDecoder();
			let buf = "";
			let name = "message";
			let dataLines: string[] = [];
			const dispatch = () => {
				const event = name;
				const raw = dataLines.join("\n");
				const empty = dataLines.length === 0;
				name = "message";
				dataLines = [];
				if (empty) return;
				let parsed: unknown = raw;
				try {
					parsed = JSON.parse(raw);
				} catch {}
				onEvent(event, parsed);
			};
			while (!ac.signal.aborted) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				for (;;) {
					const nl = buf.indexOf("\n");
					if (nl < 0) break;
					const line = buf.slice(0, nl).replace(/\r$/, "");
					buf = buf.slice(nl + 1);
					if (line === "") dispatch();
					else if (line.startsWith("event:")) name = line.slice(6).trim();
					else if (line.startsWith("id:")) lastId = line.slice(3).trim();
					else if (line.startsWith("data:"))
						dataLines.push(line.slice(5).trimStart());
				}
			}
			throw new PulsarBrowserError(
				0,
				"stream_closed",
				"The server closed the event stream",
			);
		};

		const run = async () => {
			const openedAt = Date.now();
			try {
				await read();
			} catch (err) {
				if (ac.signal.aborted) return;
				onError?.(err);
				if (ac.signal.aborted) return;
				const status = err instanceof PulsarBrowserError ? err.status : 0;
				// A token can arrive later, so 401 is worth another try.
				if (status >= 400 && status < 500 && ![401, 408, 429].includes(status))
					return;
				// The delay grows for a stream that ends soon after it opens, so
				// that clients over the stream limit do not evict each other fast.
				if (Date.now() - openedAt > RETRY_MAX_MS) delay = RETRY_MIN_MS;
				timer = setTimeout(() => void run(), delay);
				delay = Math.min(delay * 2, RETRY_MAX_MS);
			}
		};

		void run();
		return () => {
			ac.abort();
			clearTimeout(timer);
		};
	}
}
