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

export interface PulsarSubscription {
	expanded?: string[];
	window?: { before?: string; limit?: number } | null;
	session?: string | null;
	query?: string | null;
	results?: string | null;
	receipts?: string[];
	changes?: { agentId: string; mode?: "worktree" | "base" } | null;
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
		const ac = new AbortController();
		let streamId: string | null = null;
		let stopped = false;

		const run = async () => {
			try {
				const res = await this.request("/api/v1/events", {
					headers: { Accept: "text/event-stream" },
					signal: ac.signal,
				});
				if (!res.ok || !res.body) {
					throw new PulsarBrowserError(
						res.status,
						"sse_failed",
						"SSE stream failed",
					);
				}
				const reader = res.body.getReader();
				const dec = new TextDecoder();
				let buf = "";
				let evName = "message";
				let dataLines: string[] = [];

				const dispatch = () => {
					if (dataLines.length === 0) return;
					const raw = dataLines.join("\n");
					dataLines = [];
					let parsed: unknown = raw;
					try {
						parsed = JSON.parse(raw);
					} catch {}
					const name = evName;
					evName = "message";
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
				};

				while (!stopped) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += dec.decode(value, { stream: true });
					for (;;) {
						const nl = buf.indexOf("\n");
						if (nl < 0) break;
						const line = buf.slice(0, nl).replace(/\r$/, "");
						buf = buf.slice(nl + 1);
						if (line === "") dispatch();
						else if (line.startsWith(":")) continue;
						else if (line.startsWith("event:")) evName = line.slice(6).trim();
						else if (line.startsWith("data:"))
							dataLines.push(line.slice(5).trimStart());
					}
				}
			} catch (err) {
				if (!stopped && !ac.signal.aborted) opts?.onError?.(err);
			}
		};

		void run();
		return () => {
			stopped = true;
			ac.abort();
		};
	}

	/** Subscribe to a plugin's SSE stream at `/api/plugins/<id>/events`. */
	subscribePlugin(
		pluginId: string,
		onEvent: (event: string, data: unknown) => void,
		opts?: { onError?: (err: unknown) => void },
	): () => void {
		const url = `${this.baseUrl}/api/plugins/${encodeURIComponent(pluginId)}/events`;
		if (typeof EventSource !== "undefined" && !this.baseUrl) {
			const es = new EventSource(url);
			const seen = new Set<string>();
			const listen = (name: string) => {
				if (seen.has(name)) return;
				seen.add(name);
				es.addEventListener(name, (ev) => {
					const msg = ev as MessageEvent;
					let data: unknown = msg.data;
					try {
						data = JSON.parse(String(msg.data));
					} catch {}
					onEvent(name, data);
				});
			};
			es.onmessage = (ev) => {
				let parsed: unknown = ev.data;
				try {
					parsed = JSON.parse(String(ev.data));
				} catch {}
				if (
					parsed &&
					typeof parsed === "object" &&
					"event" in parsed &&
					"data" in parsed
				) {
					const p = parsed as { event: string; data: unknown };
					onEvent(p.event, p.data);
				} else {
					onEvent("message", parsed);
				}
			};
			es.onerror = (ev) => opts?.onError?.(ev);
			listen("plugin");
			return () => es.close();
		}
		const ac = new AbortController();
		let stopped = false;
		void (async () => {
			try {
				const res = await this.fetchFn(url, {
					headers: this.headers({ Accept: "text/event-stream" }),
					signal: ac.signal,
				});
				if (!res.ok || !res.body) return;
				const reader = res.body.getReader();
				const dec = new TextDecoder();
				let buf = "";
				let evName = "message";
				let dataLines: string[] = [];
				while (!stopped) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += dec.decode(value, { stream: true });
					for (;;) {
						const nl = buf.indexOf("\n");
						if (nl < 0) break;
						const line = buf.slice(0, nl).replace(/\r$/, "");
						buf = buf.slice(nl + 1);
						if (line === "") {
							if (dataLines.length > 0) {
								const raw = dataLines.join("\n");
								dataLines = [];
								let parsed: unknown = raw;
								try {
									parsed = JSON.parse(raw);
								} catch {}
								onEvent(evName, parsed);
								evName = "message";
							}
						} else if (line.startsWith("event:")) {
							evName = line.slice(6).trim();
						} else if (line.startsWith("data:")) {
							dataLines.push(line.slice(5).trimStart());
						}
					}
				}
			} catch (err) {
				if (!stopped && !ac.signal.aborted) opts?.onError?.(err);
			}
		})();
		return () => {
			stopped = true;
			ac.abort();
		};
	}
}
