import { randomBytes } from "node:crypto";
import { neutralizeHumanTag } from "../../../human-tag.ts";
import type { PluginStorageApi } from "../../../plugin-sdk.ts";

export const MAX_WIDGET_STATE_BYTES = 1024 * 1024;
export const WIDGET_FRAME_CSP =
	"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-ancestors 'self'";

export const WIDGETS_STORAGE_KEY = "widgets.json";

export interface WidgetVersion {
	readonly version: number;
	readonly html: string;
	readonly createdAt: number;
}

export interface WidgetRecord {
	readonly id: string;
	title: string;
	sessionId: string | null;
	state: Record<string, unknown>;
	latestVersion: number;
	versions: WidgetVersion[];
	readonly createdAt: number;
	updatedAt: number;
}

export interface WidgetSummary {
	readonly id: string;
	readonly title: string;
	readonly sessionId: string | null;
	readonly latestVersion: number;
	readonly versions: number[];
	readonly stateBytes: number;
	readonly frameUrl: string;
	readonly viewers: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface WidgetViewer {
	readonly viewerId: string;
	readonly name: string;
	readonly joinedAt: number;
	lastSeen: number;
}

export class ArtifactError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(message: string, code = "invalid_request", status = 400) {
		super(message);
		this.name = "ArtifactError";
		this.code = code;
		this.status = status;
	}
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Validate serialized UTF-8 byte length against the strict 1 MiB limit. */
export function assertWidgetStateSize(state: unknown): {
	json: string;
	bytes: number;
} {
	if (!isPlainObject(state)) {
		throw new ArtifactError(
			"widget state must be a plain JSON object",
			"invalid_state",
			400,
		);
	}
	const json = JSON.stringify(state);
	const bytes = Buffer.byteLength(json, "utf8");
	if (bytes > MAX_WIDGET_STATE_BYTES) {
		throw new ArtifactError(
			`widget state exceeds 1 MiB limit (${bytes} > ${MAX_WIDGET_STATE_BYTES} bytes)`,
			"state_too_large",
			413,
		);
	}
	return { json, bytes };
}

function mergeState(
	base: Record<string, unknown>,
	patch: unknown,
): Record<string, unknown> {
	if (!isPlainObject(patch)) {
		throw new ArtifactError(
			"state patch must be a plain JSON object",
			"invalid_state",
			400,
		);
	}
	const next: Record<string, unknown> = { ...base };
	for (const [k, v] of Object.entries(patch)) {
		if (UNSAFE_KEYS.has(k)) continue;
		next[k] = v;
	}
	assertWidgetStateSize(next);
	return next;
}

function escapeJsonForScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

/**
 * Inject a minimal, opaque-origin safe `window.pulsar` postMessage bridge
 * scoped strictly to `(widgetId, version)`. Never exposes cookies, tokens,
 * or parent origin APIs.
 */
export function renderWidgetFrameHtml(
	widget: WidgetRecord,
	version: WidgetVersion,
): string {
	const bridge = `<script>(function(){
var WIDGET_ID=${escapeJsonForScript(widget.id)};
var VERSION=${escapeJsonForScript(version.version)};
var state=${escapeJsonForScript(widget.state)};
var listeners=[];
function clone(v){try{return JSON.parse(JSON.stringify(v));}catch(e){return {};}}
function notify(){var s=clone(state);for(var i=0;i<listeners.length;i++){try{listeners[i](s);}catch(e){}}}
window.addEventListener("message",function(ev){
  var d=ev&&ev.data;
  if(!d||typeof d!=="object"||d.widgetId!==WIDGET_ID)return;
  if(d.type==="pulsar:widget:state"&&d.state&&typeof d.state==="object"&&!Array.isArray(d.state)){
    state=clone(d.state);
    notify();
  }
});
Object.defineProperty(window,"pulsar",{configurable:false,enumerable:true,value:Object.freeze({
  widgetId:WIDGET_ID,
  version:VERSION,
  getState:function(){return clone(state);},
  setState:function(patch){
    if(!patch||typeof patch!=="object"||Array.isArray(patch))return;
    for(var k in patch){if(Object.prototype.hasOwnProperty.call(patch,k)&&k!=="__proto__"&&k!=="constructor"&&k!=="prototype"){state[k]=patch[k];}}
    window.parent.postMessage({type:"pulsar:widget:setState",widgetId:WIDGET_ID,version:VERSION,patch:patch},"*");
    notify();
  },
  onState:function(fn){
    if(typeof fn!=="function")return function(){};
    listeners.push(fn);
    try{fn(clone(state));}catch(e){}
    return function(){var i=listeners.indexOf(fn);if(i>=0)listeners.splice(i,1);};
  },
  sendToAgent:function(payload){
    window.parent.postMessage({type:"pulsar:widget:send",widgetId:WIDGET_ID,version:VERSION,payload:payload},"*");
  }
})});
})();</script>`;

	const html = version.html;
	const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
	if (headMatch) {
		const idx = headMatch.index + headMatch[0].length;
		return `${html.slice(0, idx)}${bridge}${html.slice(idx)}`;
	}
	const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html);
	if (htmlMatch) {
		const idx = htmlMatch.index + htmlMatch[0].length;
		return `${html.slice(0, idx)}<head>${bridge}</head>${html.slice(idx)}`;
	}
	return `<!doctype html><html><head>${bridge}</head><body>${html}</body></html>`;
}

export function widgetFrameResponse(
	widget: WidgetRecord,
	version: WidgetVersion,
): Response {
	return new Response(renderWidgetFrameHtml(widget, version), {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": WIDGET_FRAME_CSP,
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
		},
	});
}

export class WidgetStore {
	private readonly storage: PluginStorageApi;
	private readonly widgets = new Map<string, WidgetRecord>();
	private readonly presence = new Map<string, Map<string, WidgetViewer>>();
	private loading: Promise<void> | null = null;

	constructor(storage: PluginStorageApi) {
		this.storage = storage;
	}

	/** Every caller waits for the same read, so none writes before it ends. */
	ensureLoaded(): Promise<void> {
		this.loading ??= this.load().catch((err) => {
			this.loading = null;
			throw err;
		});
		return this.loading;
	}

	private async load(): Promise<void> {
		const saved = await this.storage.readJson<{ widgets?: WidgetRecord[] }>(
			WIDGETS_STORAGE_KEY,
			{ widgets: [] },
		);
		if (Array.isArray(saved.widgets)) {
			for (const w of saved.widgets) {
				if (w && typeof w.id === "string" && Array.isArray(w.versions)) {
					this.widgets.set(w.id, w);
				}
			}
		}
	}

	/** Saves one new or changed widget; a failed write leaves the old one. */
	private async save(next: WidgetRecord): Promise<void> {
		const before = this.widgets.get(next.id);
		this.widgets.set(next.id, next);
		try {
			await this.persist();
		} catch (err) {
			if (this.widgets.get(next.id) === next) {
				if (before) this.widgets.set(next.id, before);
				else this.widgets.delete(next.id);
			}
			throw err;
		}
	}

	private async persist(): Promise<void> {
		await this.storage.writeJson(WIDGETS_STORAGE_KEY, {
			widgets: [...this.widgets.values()],
		});
	}

	private summarize(w: WidgetRecord): WidgetSummary {
		const viewers = this.presence.get(w.id)?.size ?? 0;
		return {
			id: w.id,
			title: w.title,
			sessionId: w.sessionId,
			latestVersion: w.latestVersion,
			versions: w.versions.map((v) => v.version),
			stateBytes: Buffer.byteLength(JSON.stringify(w.state), "utf8"),
			frameUrl: `/api/plugins/artifacts/frame/${encodeURIComponent(w.id)}/${w.latestVersion}`,
			viewers,
			createdAt: w.createdAt,
			updatedAt: w.updatedAt,
		};
	}

	async publish(input: {
		title: unknown;
		html: unknown;
		sessionId?: unknown;
		widgetId?: unknown;
		initialState?: unknown;
	}): Promise<{ widget: WidgetSummary; version: number }> {
		await this.ensureLoaded();
		if (typeof input.html !== "string" || !input.html.trim()) {
			throw new ArtifactError("html must be a non-empty string");
		}
		const title =
			typeof input.title === "string" && input.title.trim()
				? input.title.trim().slice(0, 120)
				: "Untitled Widget";
		const sessionId =
			typeof input.sessionId === "string" && input.sessionId.trim()
				? input.sessionId.trim()
				: null;
		const now = Date.now();

		if (
			input.widgetId !== undefined &&
			input.widgetId !== null &&
			input.widgetId !== ""
		) {
			if (typeof input.widgetId !== "string") {
				throw new ArtifactError("widgetId must be a string");
			}
			const existing = this.widgets.get(input.widgetId);
			if (!existing) {
				throw new ArtifactError(
					`widget "${input.widgetId}" not found`,
					"not_found",
					404,
				);
			}
			const nextVersion = existing.latestVersion + 1;
			const next: WidgetRecord = {
				...existing,
				latestVersion: nextVersion,
				updatedAt: now,
				versions: [
					...existing.versions,
					{ version: nextVersion, html: input.html, createdAt: now },
				],
			};
			if (input.initialState !== undefined) {
				assertWidgetStateSize(input.initialState);
				next.state = JSON.parse(JSON.stringify(input.initialState));
			}
			if (typeof input.title === "string" && input.title.trim()) {
				next.title = title;
			}
			if (input.sessionId !== undefined) {
				next.sessionId = sessionId;
			}
			await this.save(next);
			return { widget: this.summarize(next), version: nextVersion };
		}

		let state: Record<string, unknown> = {};
		if (input.initialState !== undefined) {
			const checked = assertWidgetStateSize(input.initialState);
			state = JSON.parse(checked.json);
		}
		const id = `w_${randomBytes(6).toString("hex")}`;
		const record: WidgetRecord = {
			id,
			title,
			sessionId,
			state,
			latestVersion: 1,
			versions: [{ version: 1, html: input.html, createdAt: now }],
			createdAt: now,
			updatedAt: now,
		};
		await this.save(record);
		return { widget: this.summarize(record), version: 1 };
	}

	async list(sessionId?: string): Promise<WidgetSummary[]> {
		await this.ensureLoaded();
		const out: WidgetSummary[] = [];
		for (const w of this.widgets.values()) {
			if (sessionId && w.sessionId !== sessionId) continue;
			out.push(this.summarize(w));
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async get(id: string): Promise<WidgetRecord | undefined> {
		await this.ensureLoaded();
		return this.widgets.get(id);
	}

	async getSummary(id: string): Promise<WidgetSummary | undefined> {
		const w = await this.get(id);
		return w ? this.summarize(w) : undefined;
	}

	async getVersion(
		id: string,
		versionNum: number,
	): Promise<{ widget: WidgetRecord; version: WidgetVersion } | undefined> {
		const w = await this.get(id);
		if (!w) return undefined;
		const version = w.versions.find((v) => v.version === versionNum);
		if (!version) return undefined;
		return { widget: w, version };
	}

	async updateState(
		id: string,
		patch: unknown,
	): Promise<{
		widgetId: string;
		state: Record<string, unknown>;
		stateBytes: number;
	}> {
		await this.ensureLoaded();
		const w = this.widgets.get(id);
		if (!w) {
			throw new ArtifactError(`widget "${id}" not found`, "not_found", 404);
		}
		const next = mergeState(w.state, patch);
		await this.save({ ...w, state: next, updatedAt: Date.now() });
		const stateBytes = Buffer.byteLength(JSON.stringify(next), "utf8");
		return { widgetId: id, state: next, stateBytes };
	}

	formatAgentMessage(widget: WidgetRecord, payload: unknown): string {
		const raw =
			typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
		const bytes = Buffer.byteLength(raw, "utf8");
		if (bytes > MAX_WIDGET_STATE_BYTES) {
			throw new ArtifactError(
				`payload exceeds 1 MiB limit (${bytes} > ${MAX_WIDGET_STATE_BYTES} bytes)`,
				"payload_too_large",
				413,
			);
		}
		const safeTitle = neutralizeHumanTag(widget.title);
		const safePayload = neutralizeHumanTag(raw);
		return neutralizeHumanTag(
			`[widget:${widget.id}] Widget event from "${safeTitle}" (${widget.id}):\n${safePayload}`,
		);
	}

	async updatePresence(
		id: string,
		action: unknown,
		viewerIdRaw?: unknown,
		nameRaw?: unknown,
	): Promise<{ widgetId: string; viewers: WidgetViewer[] }> {
		await this.ensureLoaded();
		if (!this.widgets.has(id)) {
			throw new ArtifactError(`widget "${id}" not found`, "not_found", 404);
		}
		let map = this.presence.get(id);
		if (!map) {
			map = new Map();
			this.presence.set(id, map);
		}
		const now = Date.now();
		if (action === "join") {
			const viewerId =
				typeof viewerIdRaw === "string" && viewerIdRaw.trim()
					? viewerIdRaw.trim().slice(0, 80)
					: `v_${randomBytes(4).toString("hex")}`;
			const name =
				typeof nameRaw === "string" && nameRaw.trim()
					? nameRaw.trim().slice(0, 64)
					: viewerId;
			const existing = map.get(viewerId);
			if (existing) {
				existing.lastSeen = now;
			} else {
				map.set(viewerId, {
					viewerId,
					name,
					joinedAt: now,
					lastSeen: now,
				});
			}
		} else if (action === "leave") {
			if (typeof viewerIdRaw === "string" && viewerIdRaw.trim()) {
				map.delete(viewerIdRaw.trim());
				if (map.size === 0) this.presence.delete(id);
			}
		} else if (action !== "list" && action !== undefined) {
			throw new ArtifactError(
				'presence action must be "join", "leave", or "list"',
				"invalid_action",
				400,
			);
		}
		return {
			widgetId: id,
			viewers: [...(this.presence.get(id)?.values() ?? [])],
		};
	}

	clearPresence() {
		this.presence.clear();
	}
}
