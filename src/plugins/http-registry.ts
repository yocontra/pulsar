import type {
	HttpRouteContribution,
	HttpUiContribution,
	PluginCspPolicy,
	PluginId,
	PluginPrincipal,
} from "../plugin-sdk.ts";
import { HTTP_ROUTE, HTTP_UI } from "../plugin-sdk.ts";
import type { EventBus } from "../service/events.ts";
import type { FedHandler } from "../transport/http-schemas.ts";
import { fedIdentities } from "./internal.ts";
import type { PluginKernel } from "./kernel.ts";

const SAFE_TOKEN_RE = /^[a-zA-Z0-9'":/._*?+-]+$/;
const ALLOWED_TOP_PREFIXES = new Set(["/fed"]);

function cleanTokens(
	values: readonly string[] | undefined,
	extraFilter?: (tok: string) => boolean,
): string[] {
	if (!values) return [];
	const out: string[] = [];
	for (const raw of values) {
		const tok = raw.trim();
		if (!tok) continue;
		if (tok.includes(";") || tok.includes("\r") || tok.includes("\n")) continue;
		if (tok === "*" || tok === "'unsafe-eval'") continue;
		if (!SAFE_TOKEN_RE.test(tok)) continue;
		if (extraFilter && !extraFilter(tok)) continue;
		if (!out.includes(tok)) out.push(tok);
	}
	return out;
}

/**
 * Builds a validated additive CSP header scoped strictly to a plugin's UI responses.
 * Never weakens `frame-ancestors`, `form-action`, or `object-src`, and forbids
 * `'unsafe-inline'` in `script-src`, `'unsafe-eval'`, `*`, and `data:` scripts.
 */
export function buildPluginCsp(policy?: PluginCspPolicy): string {
	const scriptTokens = [
		"'self'",
		...cleanTokens(
			policy?.scriptSrc,
			(t) => t === "'self'" || t === "'wasm-unsafe-eval'",
		),
	];
	const dedup = (arr: string[]) => [...new Set(arr)];
	const dir = (name: string, base: string[], extra?: readonly string[]) =>
		`${name} ${dedup([...base, ...cleanTokens(extra)]).join(" ")}`;

	const directives = [
		"default-src 'self'",
		dir("script-src", dedup(scriptTokens)),
		...(policy?.styleSrc?.length
			? [dir("style-src", ["'self'"], policy.styleSrc)]
			: []),
		dir("img-src", ["'self'", "data:", "blob:"], policy?.imgSrc),
		...(policy?.fontSrc?.length
			? [dir("font-src", ["'self'"], policy.fontSrc)]
			: []),
		...(policy?.connectSrc?.length
			? [dir("connect-src", ["'self'"], policy.connectSrc)]
			: []),
		...(policy?.workerSrc?.length
			? [dir("worker-src", ["'self'"], policy.workerSrc)]
			: []),
		...(policy?.mediaSrc?.length
			? [dir("media-src", ["'self'"], policy.mediaSrc)]
			: []),
		dir("frame-src", ["'self'", "blob:"], policy?.frameSrc),
		"frame-ancestors 'self'",
		`base-uri ${policy?.baseUri === "'self'" ? "'self'" : "'none'"}`,
		"form-action 'none'",
		"object-src 'none'",
	];
	return directives.join("; ");
}

export interface PluginApiEntry {
	pluginId: PluginId;
	contribution: HttpRouteContribution;
}

export interface PluginUiEntry {
	pluginId: PluginId;
	contribution: HttpUiContribution;
	csp: string;
}

export interface PublicPluginEntry {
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

interface SseClient {
	send: (chunk: string) => void;
	close: () => void;
}

const SSE_KEEPALIVE_MS = 25_000;
const MAX_SSE_PER_PLUGIN = 32;
/** Bytes that may wait for a client that does not read. */
const MAX_SSE_QUEUE = 8 * 1024 * 1024;

export class PluginHttpRegistry {
	private readonly apis = new Map<string, PluginApiEntry>();
	private readonly topPrefixes = new Map<string, PluginApiEntry>();
	private readonly uis = new Map<string, PluginUiEntry>();
	private readonly sseClients = new Map<string, Set<SseClient>>();
	private readonly sseUnsubs = new Map<string, () => void>();
	private rootUiPref: string | null | undefined = undefined;
	private kernel: PluginKernel | null = null;
	private events: EventBus | null = null;
	private legacyFed: FedHandler | null = null;
	private onChanged: () => void = () => {};
	private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
	private unsubRoutes: (() => void) | null = null;
	private unsubUis: (() => void) | null = null;

	constructor(opts?: { events?: EventBus; onChanged?: () => void }) {
		this.events = opts?.events ?? null;
		if (opts?.onChanged) this.onChanged = opts.onChanged;
	}

	setOnChanged(fn: () => void) {
		this.onChanged = fn;
	}

	attachKernel(kernel: PluginKernel, events: EventBus) {
		this.detach();
		this.kernel = kernel;
		this.events = events;
		this.rootUiPref = kernel.rootUiPreference;
		this.unsubRoutes = kernel.observePoint(HTTP_ROUTE, (entries) => {
			this.apis.clear();
			this.topPrefixes.clear();
			for (const e of entries) {
				if (e.value.prefix) {
					const prefix = e.value.prefix.replace(/\/+$/, "");
					if (ALLOWED_TOP_PREFIXES.has(prefix)) {
						this.topPrefixes.set(prefix, {
							pluginId: e.pluginId,
							contribution: e.value,
						});
					}
				} else {
					this.apis.set(e.pluginId, {
						pluginId: e.pluginId,
						contribution: e.value,
					});
				}
			}
			this.onChanged();
		});
		this.unsubUis = kernel.observePoint(HTTP_UI, (entries) => {
			this.uis.clear();
			for (const e of entries) {
				this.uis.set(e.pluginId, {
					pluginId: e.pluginId,
					contribution: e.value,
					csp: buildPluginCsp(e.value.csp),
				});
			}
			this.onChanged();
		});
	}

	syncRootUiFromKernel() {
		if (!this.kernel) return;
		this.rootUiPref = this.kernel.rootUiPreference;
	}

	setRootUiPreference(id: string | null | undefined) {
		this.rootUiPref = id;
		this.onChanged();
	}

	setLegacyFed(fed: FedHandler | null) {
		this.legacyFed = fed;
	}

	getFed(): FedHandler | null {
		const top = this.topPrefixes.get("/fed");
		if (top) {
			return {
				handle: async (req, who) => {
					const ctx = {
						pluginId: top.pluginId,
						principal: (who
							? {
									kind: "human",
									login: who.login,
									node: who.node,
									nodeId: who.nodeId,
								}
							: { kind: "peer", machineId: "" }) as PluginPrincipal,
						session: null,
						path: new URL(req.url).pathname,
						params: {},
					};
					if (who) fedIdentities.set(ctx, who);
					return await top.contribution.fetch(req, ctx);
				},
			};
		}
		return this.legacyFed;
	}

	getApi(pluginId: string): PluginApiEntry | undefined {
		return this.apis.get(pluginId);
	}

	getUi(pluginId: string): PluginUiEntry | undefined {
		return this.uis.get(pluginId);
	}

	/** Direct registration helper for tests without a full PluginKernel. */
	registerApi(
		pluginId: PluginId,
		contribution: HttpRouteContribution,
	): () => void {
		const entry = { pluginId, contribution };
		if (contribution.prefix && ALLOWED_TOP_PREFIXES.has(contribution.prefix)) {
			this.topPrefixes.set(contribution.prefix, entry);
			this.onChanged();
			return () => {
				if (this.topPrefixes.get(contribution.prefix!) === entry) {
					this.topPrefixes.delete(contribution.prefix!);
					this.onChanged();
				}
			};
		}
		this.apis.set(pluginId, entry);
		this.onChanged();
		return () => {
			if (this.apis.get(pluginId) === entry) {
				this.apis.delete(pluginId);
				this.onChanged();
			}
		};
	}

	registerUi(pluginId: PluginId, contribution: HttpUiContribution): () => void {
		const entry: PluginUiEntry = {
			pluginId,
			contribution,
			csp: buildPluginCsp(contribution.csp),
		};
		this.uis.set(pluginId, entry);
		this.onChanged();
		return () => {
			if (this.uis.get(pluginId) === entry) {
				this.uis.delete(pluginId);
				this.onChanged();
			}
		};
	}

	resolveRootUi(): PluginUiEntry | null {
		this.syncRootUiFromKernel();
		if (this.rootUiPref === null) return null;
		if (typeof this.rootUiPref === "string") {
			const explicit = this.uis.get(this.rootUiPref);
			if (explicit) return explicit;
			return null;
		}
		const web = this.uis.get("web");
		if (web && web.contribution.rootCandidate !== false) return web;
		for (const entry of this.uis.values()) {
			if (entry.contribution.rootCandidate) return entry;
		}
		return null;
	}

	wantsHttp(): boolean {
		return this.uis.size > 0 || this.apis.size > 0 || this.topPrefixes.size > 0;
	}

	listPublic(): { rootUi: string | null; items: PublicPluginEntry[] } {
		const root = this.resolveRootUi();
		const ids = new Set<string>([...this.uis.keys(), ...this.apis.keys()]);
		const items: PublicPluginEntry[] = [];
		for (const id of ids) {
			const meta = this.kernel?.getPluginMeta(id);
			const ui = this.uis.get(id);
			const api = this.apis.get(id);
			items.push({
				id,
				name: meta?.name ?? ui?.contribution.title ?? id,
				...(meta?.version ? { version: meta.version } : {}),
				...(meta?.description ? { description: meta.description } : {}),
				ui: ui
					? {
							path: `/p/${id}/`,
							isRoot: root?.pluginId === id,
							...(ui.contribution.title
								? { title: ui.contribution.title }
								: {}),
							...(ui.contribution.icon ? { icon: ui.contribution.icon } : {}),
						}
					: null,
				apiPath: api ? `/api/plugins/${id}` : null,
				eventsPath: `/api/plugins/${id}/events`,
			});
		}
		items.sort((a, b) => a.id.localeCompare(b.id));
		return { rootUi: root?.pluginId ?? null, items };
	}

	get activeStreamCount(): number {
		let total = 0;
		for (const set of this.sseClients.values()) total += set.size;
		return total;
	}

	private ensureKeepalive() {
		if (this.keepaliveTimer) return;
		this.keepaliveTimer = setInterval(() => {
			for (const set of this.sseClients.values()) {
				for (const c of [...set]) {
					try {
						c.send(": keepalive\n\n");
					} catch {
						c.close();
					}
				}
			}
		}, SSE_KEEPALIVE_MS);
		this.keepaliveTimer.unref?.();
	}

	private stopKeepaliveIfIdle() {
		if (this.activeStreamCount === 0 && this.keepaliveTimer) {
			clearInterval(this.keepaliveTimer);
			this.keepaliveTimer = null;
		}
	}

	openSse(pluginId: string, signal?: AbortSignal): ReadableStream<Uint8Array> {
		const encoder = new TextEncoder();
		let set = this.sseClients.get(pluginId);
		if (!set) {
			set = new Set();
			this.sseClients.set(pluginId, set);
		}
		if (set.size >= MAX_SSE_PER_PLUGIN) {
			const oldest = set.values().next().value;
			oldest?.close();
		}
		if (!this.sseUnsubs.has(pluginId) && this.events) {
			const unsub = this.events.onPlugin(pluginId, (event, data) => {
				const clients = this.sseClients.get(pluginId);
				if (!clients) return;
				const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
				for (const c of [...clients]) {
					try {
						c.send(frame);
					} catch {
						c.close();
					}
				}
			});
			this.sseUnsubs.set(pluginId, unsub);
		}

		let client: SseClient | null = null;
		let closed = false;
		const cleanup = () => {
			if (closed) return;
			closed = true;
			if (client) {
				const cur = this.sseClients.get(pluginId);
				cur?.delete(client);
				if (cur && cur.size === 0) {
					this.sseClients.delete(pluginId);
					this.sseUnsubs.get(pluginId)?.();
					this.sseUnsubs.delete(pluginId);
				}
			}
			this.stopKeepaliveIfIdle();
		};

		return new ReadableStream<Uint8Array>(
			{
				start: (controller) => {
					client = {
						send: (chunk) => {
							if (closed) return;
							if ((controller.desiredSize ?? 0) <= 0) {
								cleanup();
								controller.error(new Error("the client is too slow"));
								return;
							}
							controller.enqueue(encoder.encode(chunk));
						},
						close: () => {
							cleanup();
							try {
								controller.close();
							} catch {}
						},
					};
					set.add(client);
					this.ensureKeepalive();
					client.send(
						`event: ready\ndata: ${JSON.stringify({ pluginId })}\n\n`,
					);
					signal?.addEventListener(
						"abort",
						() => {
							client?.close();
						},
						{ once: true },
					);
				},
				cancel: () => {
					cleanup();
				},
			},
			{ highWaterMark: MAX_SSE_QUEUE, size: (chunk) => chunk?.byteLength ?? 0 },
		);
	}

	closeAllStreams() {
		for (const set of [...this.sseClients.values()]) {
			for (const c of [...set]) c.close();
		}
		this.sseClients.clear();
		for (const unsub of this.sseUnsubs.values()) unsub();
		this.sseUnsubs.clear();
		if (this.keepaliveTimer) {
			clearInterval(this.keepaliveTimer);
			this.keepaliveTimer = null;
		}
	}

	detach() {
		this.unsubRoutes?.();
		this.unsubRoutes = null;
		this.unsubUis?.();
		this.unsubUis = null;
		this.closeAllStreams();
		this.kernel = null;
	}
}
