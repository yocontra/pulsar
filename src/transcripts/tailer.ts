import { type FSWatcher, type Stats, watch } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { debugLog } from "../log.ts";
import { isAcpPdf, readAcpMedia } from "./acp-images.ts";
import { sniffImage } from "./image-type.ts";
import { base64Bytes, blobHash, dataUrl } from "./summary.ts";
import {
	DOCUMENT_MAX_BYTES,
	IMAGE_MAX_BYTES,
	type ImageResult,
	type ImageSource,
	newParseState,
	type ParseState,
	type TranscriptEvent,
	type TranscriptPage,
	type TranscriptSource,
} from "./types.ts";

export { sniffImage } from "./image-type.ts";

export type ParseFn = (chunk: string, state: ParseState) => TranscriptEvent[];

/** A session's transcript as the tailer needs it. */
export interface ResolvedTranscript {
	source: TranscriptSource;
	parse: ParseFn;
	cwd?: string | null;
	turnFailed?: (tail: string) => boolean;
}

/** A folder scan can guess another session's file while this one is open. */
const selectSource = (
	current: ResolvedTranscript | null | undefined,
	next: ResolvedTranscript | null,
): ResolvedTranscript | null =>
	current?.source.kind === "file" &&
	next?.source.kind === "file" &&
	next.source.guess &&
	next.source.path !== current.source.path
		? current
		: next;

export type TranscriptResolver = (
	agentId: string,
) => ResolvedTranscript | null | Promise<ResolvedTranscript | null>;

export type TranscriptListener = (events: TranscriptEvent[]) => unknown;
export type TranscriptTap = (
	agentId: string,
	events: TranscriptEvent[],
) => void;

export interface TailerOptions {
	resolve: TranscriptResolver;
	pollMs?: number;
	resolveMs?: number;
	pageBytes?: number;
	maxPageBytes?: number;
	pageEvents?: number;
	queueLimit?: number;
	imageUrl?: (agentId: string, imageId: string) => string;
	imageIndexLimit?: number;
}

const DEFAULTS = {
	pollMs: 1000,
	resolveMs: 5000,
	pageBytes: 256 * 1024,
	maxPageBytes: 8 * 1024 * 1024,
	pageEvents: 200,
	queueLimit: 1000,
	imageUrl: (agentId: string, imageId: string) =>
		`/api/v1/agents/${encodeURIComponent(agentId)}/transcript/images/${encodeURIComponent(imageId)}`,
	imageIndexLimit: 50_000,
};

type Options = typeof DEFAULTS & { resolve: TranscriptResolver };

const IMAGE_LINE_MAX = 64 * 1024 * 1024;
const NEWLINE = 0x0a;
export const MAX_READ = 4 * 1024 * 1024;
export const MAX_LIVE_LINE = 64 * 1024 * 1024;

async function readRange(
	path: string,
	start: number,
	end: number,
): Promise<Buffer> {
	const len = Math.max(0, end - start);
	const buf = Buffer.alloc(len);
	if (len === 0) return buf;
	const fh = await open(path, "r");
	try {
		let done = 0;
		while (done < len) {
			const { bytesRead } = await fh.read(buf, done, len - done, start + done);
			if (bytesRead <= 0) break;
			done += bytesRead;
		}
		return done === len ? buf : buf.subarray(0, done);
	} finally {
		await fh.close();
	}
}

const statOrNull = (path: string): Promise<Stats | null> =>
	stat(path).catch(() => null);

const evictOldest = <K, V>(map: Map<K, V>, limit: number) => {
	for (const k of map.keys()) {
		if (map.size <= limit) break;
		map.delete(k);
	}
};

const isValidSource = async (r: ResolvedTranscript) =>
	r.source.kind !== "file" || !r.source.validate || (await r.source.validate());

async function contentStart(
	path: string,
	headerLine: boolean | undefined,
): Promise<number | null> {
	if (!headerLine) return 0;
	const st = await statOrNull(path);
	if (!st) return null;
	for (let pos = 0, w = 4096; pos < st.size; w = Math.min(w * 2, MAX_READ)) {
		const buf = await readRange(path, pos, Math.min(st.size, pos + w));
		if (!buf.length) return null;
		const nl = buf.indexOf(NEWLINE);
		if (nl >= 0) return pos + nl + 1;
		pos += buf.length;
	}
	return null;
}

async function lastLineEnd(
	path: string,
	floor: number,
	end: number,
): Promise<number> {
	for (let hi = end, w = 4096; hi > floor; w = Math.min(w * 2, MAX_READ)) {
		const lo = Math.max(floor, hi - w);
		const nl = (await readRange(path, lo, hi)).lastIndexOf(NEWLINE);
		if (nl >= 0) return lo + nl + 1;
		hi = lo;
	}
	return floor;
}

interface Line {
	offset: number;
	length: number;
	text: string;
}

function lines(buf: Buffer, base: number): Line[] {
	const out: Line[] = [];
	for (let from = 0; ; ) {
		const nl = buf.indexOf(NEWLINE, from);
		if (nl < 0) break;
		if (nl > from)
			out.push({
				offset: base + from,
				length: nl - from,
				text: buf.subarray(from, nl).toString("utf8"),
			});
		from = nl + 1;
	}
	return out;
}

/** Keeps the first position of each id with its last value. */
export function dedupe(events: TranscriptEvent[]): TranscriptEvent[] {
	const index = new Map<string, number>();
	const out: TranscriptEvent[] = [];
	for (const e of events) {
		const at = index.get(e.id);
		if (at === undefined) {
			index.set(e.id, out.length);
			out.push(e);
		} else out[at] = e;
	}
	return out;
}

interface ImageLocation {
	path: string;
	ino: number;
	offset: number;
	length: number;
}

class ImageIndex {
	private readonly map = new Map<string, ImageLocation>();
	private readonly opts: Options;

	constructor(opts: Options) {
		this.opts = opts;
	}

	private static key(agentId: string, imageId: string) {
		return `${agentId}\0${imageId}`;
	}

	urls(agentId: string, events: TranscriptEvent[]) {
		for (const e of events) {
			for (const img of e.images ?? [])
				img.url = this.opts.imageUrl(agentId, img.id);
			for (const doc of e.documents ?? [])
				doc.url = this.opts.imageUrl(agentId, doc.id);
		}
	}

	add(
		agentId: string,
		file: { path: string; ino: number },
		line: { offset: number; length: number },
		state: ParseState,
		events: TranscriptEvent[],
	) {
		this.urls(agentId, events);
		if (!state.images.size) return;
		for (const id of state.images.keys()) {
			const key = ImageIndex.key(agentId, id);
			this.map.delete(key);
			this.map.set(key, { ...file, offset: line.offset, length: line.length });
		}
		state.images.clear();
		evictOldest(this.map, this.opts.imageIndexLimit);
	}

	get(agentId: string, imageId: string) {
		return this.map.get(ImageIndex.key(agentId, imageId));
	}
}

function walk(value: unknown, at: Array<string | number>): unknown {
	let cur = value;
	for (const step of at) {
		if (step === "<json>") {
			if (typeof cur !== "string") return undefined;
			try {
				cur = JSON.parse(cur) as unknown;
			} catch {
				return undefined;
			}
		} else if (cur && typeof cur === "object")
			cur = (cur as Record<string | number, unknown>)[step];
		else return undefined;
	}
	return cur;
}

async function blobFile(
	transcript: string,
	hash: string,
): Promise<string | null> {
	let dir = dirname(transcript);
	for (let i = 0; i < 8; i++) {
		if (basename(dir) === "sessions") {
			const file = join(dirname(dir), "blobs", hash);
			return (await statOrNull(file))?.isFile() ? file : null;
		}
		const up = dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	return null;
}

async function decodeImage(
	value: unknown,
	source: ImageSource,
	transcript: string,
): Promise<ImageResult> {
	if (source.encoding === "acp-media") {
		const data = await readAcpMedia(transcript, value);
		if (!data) return { ok: false, reason: "not_found" };
		const mediaType =
			source.mediaType === "application/pdf" && isAcpPdf(data)
				? "application/pdf"
				: sniffImage(data);
		return mediaType && mediaType === source.mediaType
			? { ok: true, mediaType, data }
			: { ok: false, reason: "unsupported" };
	}
	if (typeof value !== "string") return { ok: false, reason: "not_found" };
	if (source.mediaType === "application/pdf") {
		if (source.encoding !== "base64")
			return { ok: false, reason: "unsupported" };
		if (base64Bytes(value) > DOCUMENT_MAX_BYTES)
			return { ok: false, reason: "too_large" };
		const pdf = Buffer.from(value, "base64");
		return pdf.subarray(0, 5).toString("latin1") === "%PDF-"
			? { ok: true, mediaType: "application/pdf", data: pdf }
			: { ok: false, reason: "unsupported" };
	}
	let data: Buffer;
	if (source.encoding === "blob") {
		const hash = blobHash(value);
		const file = hash ? await blobFile(transcript, hash) : null;
		const st = file ? await statOrNull(file) : null;
		if (!file || !st) return { ok: false, reason: "not_found" };
		if (st.size > IMAGE_MAX_BYTES) return { ok: false, reason: "too_large" };
		data = await readRange(file, 0, st.size);
	} else {
		let start = 0;
		if (source.encoding === "data-url") {
			const parsed = dataUrl(value);
			if (!parsed) return { ok: false, reason: "unsupported" };
			start = parsed.start;
		}
		if (base64Bytes(value, start) > IMAGE_MAX_BYTES)
			return { ok: false, reason: "too_large" };
		data = Buffer.from(start ? value.slice(start) : value, "base64");
	}
	if (data.length > IMAGE_MAX_BYTES) return { ok: false, reason: "too_large" };
	const mediaType = sniffImage(data);
	return mediaType
		? { ok: true, mediaType, data }
		: { ok: false, reason: "unsupported" };
}

let gapSeq = 0;

/** The marker that tells a viewer events were dropped: re-page from history. */
export function gapEvent(): TranscriptEvent {
	return {
		id: `gap:${Date.now().toString(36)}:${++gapSeq}`,
		ts: Date.now(),
		role: "system",
		kind: "system",
		text: "gap",
	};
}

class Subscriber {
	private queue: TranscriptEvent[] = [];
	private busy = false;
	private scheduled = false;
	closed = false;
	private readonly fn: TranscriptListener;
	private readonly limit: number;

	constructor(fn: TranscriptListener, limit: number) {
		this.fn = fn;
		this.limit = limit;
	}

	push(events: TranscriptEvent[]) {
		if (this.closed || !events.length) return;
		this.queue.push(...events);
		if (this.queue.length > this.limit) this.queue = [gapEvent()];
		this.schedule();
	}

	private schedule() {
		if (this.busy || this.scheduled || this.closed) return;
		this.scheduled = true;
		setImmediate(() => this.flush());
	}

	private flush() {
		this.scheduled = false;
		if (this.busy || this.closed || !this.queue.length) return;
		const batch = this.queue;
		this.queue = [];
		let result: unknown;
		try {
			result = this.fn(batch);
		} catch (e) {
			debugLog(`transcript listener threw: ${(e as Error).message}`);
		}
		if (result && typeof (result as Promise<unknown>).then === "function") {
			this.busy = true;
			const done = () => {
				this.busy = false;
				this.schedule();
			};
			(result as Promise<unknown>).then(done, done);
		}
	}
}

class Watcher {
	readonly subs = new Set<Subscriber>();
	readonly ready: Promise<void>;
	private timer: NodeJS.Timeout | null = null;
	private fsWatch: FSWatcher | null = null;
	private resolved: ResolvedTranscript | null = null;
	get source(): ResolvedTranscript | null {
		return this.resolved;
	}
	private path: string | null = null;
	private ino = -1;
	private start = 0;
	private offset = 0;
	private skipping = false;
	private state: ParseState = newParseState();
	private seen = new Map<string, string>();
	private closed = false;
	private attached = false;
	private resolvedAt = 0;
	private running: Promise<void> | null = null;
	private again = false;
	private readonly agentId: string;
	private readonly opts: Options;
	private readonly images: ImageIndex;
	private readonly onEmit: TranscriptTap;

	constructor(
		agentId: string,
		opts: Options,
		images: ImageIndex,
		onEmit: TranscriptTap,
	) {
		this.agentId = agentId;
		this.opts = opts;
		this.images = images;
		this.onEmit = onEmit;
		this.ready = this.tick().then(() => {
			if (this.closed) return;
			const ms =
				this.resolved?.source.kind === "poll"
					? (this.resolved.source.intervalMs ?? this.opts.pollMs)
					: this.opts.pollMs;
			this.timer = setInterval(() => void this.tick(), ms);
			this.timer.unref?.();
		});
	}

	private async bindFile(
		resolved: ResolvedTranscript,
		fromEnd: boolean,
		emitGap: boolean,
	) {
		if (resolved.source.kind !== "file") return;
		const path = resolved.source.path;
		const st = await statOrNull(path);
		if (!st || this.closed) {
			if (!emitGap) this.resolved = null;
			return;
		}
		if (emitGap) debugLog(`transcript ${this.agentId}: now following ${path}`);
		const replacing = emitGap || this.ino !== -1;
		this.resolved = resolved;
		this.path = path;
		this.ino = st.ino;
		const start = await contentStart(path, resolved.source.headerLine);
		this.start = start ?? 0;
		this.skipping = false;
		if (fromEnd && start !== null) {
			this.offset = await lastLineEnd(path, start, st.size);
			await this.prime(resolved);
		} else {
			this.offset = this.start;
			this.state = newParseState({ atStart: true, cwd: resolved.cwd ?? null });
		}
		this.watchFile();
		if (replacing) this.emit([gapEvent()]);
	}

	private async syncSource(followOnly: boolean, fromEnd: boolean) {
		this.resolvedAt = Date.now();
		let next: ResolvedTranscript | null = null;
		try {
			const raw = await this.opts.resolve(this.agentId);
			next = followOnly ? selectSource(this.resolved, raw) : raw;
		} catch (e) {
			debugLog(
				`transcript resolve ${this.agentId} failed: ${(e as Error).message}`,
			);
		}
		if (this.closed) return;
		if (followOnly) {
			if (next?.source.kind !== "file") return;
			if (next.source.path === this.path) {
				this.resolved = next;
				return;
			}
			await this.bindFile(next, true, true);
			return;
		}
		this.resolved = next;
		if (!next || next.source.kind === "poll") return;
		await this.bindFile(next, fromEnd, false);
	}

	private async prime(resolved: ResolvedTranscript) {
		const path = this.path!;
		let from = Math.max(this.start, this.offset - this.opts.pageBytes);
		if (from > this.start) {
			const nl = (await readRange(path, from, this.offset)).indexOf(NEWLINE);
			from = nl >= 0 ? from + nl + 1 : this.offset;
		}
		this.state = newParseState({
			atStart: from === this.start,
			cwd: resolved.cwd ?? null,
		});
		try {
			const text = (await readRange(path, from, this.offset)).toString("utf8");
			if (text && (await isValidSource(resolved)))
				resolved.parse(text, this.state);
		} catch (e) {
			debugLog(`transcript prime ${path}: ${(e as Error).message}`);
		}
		this.state.images.clear();
	}

	private watchFile() {
		this.fsWatch?.close();
		this.fsWatch = null;
		if (this.closed || !this.path) return;
		try {
			const w = watch(this.path, { persistent: false }, () => void this.tick());
			this.fsWatch = w;
			w.on("error", () => {
				w.close();
				if (this.fsWatch === w) this.fsWatch = null;
			});
		} catch {}
	}

	private emit(events: TranscriptEvent[]) {
		if (this.closed || !events.length) return;
		for (const sub of this.subs) sub.push(events);
		this.onEmit(this.agentId, events);
	}

	tick(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			do {
				this.again = false;
				await this.step();
			} while (this.again && !this.closed);
		})().finally(() => {
			this.running = null;
		});
		return this.running;
	}

	private async step() {
		try {
			const attaching = !this.resolved;
			if (!this.resolved) {
				const initial = !this.attached;
				this.attached = true;
				await this.syncSource(false, initial);
				if (!this.resolved || this.closed) return;
			}
			if (this.resolved.source.kind === "poll") await this.poll(attaching);
			else {
				if (await this.readFile(this.resolved)) this.again = true;
				if (
					this.resolved &&
					!this.closed &&
					Date.now() - this.resolvedAt >= this.opts.resolveMs
				)
					await this.syncSource(true, true);
			}
		} catch (e) {
			debugLog(`transcript tick ${this.agentId}: ${(e as Error).message}`);
		}
	}

	private async readFile(resolved: ResolvedTranscript) {
		const path = this.path!;
		const st = await statOrNull(path);
		if (!st) {
			this.resolved = null;
			this.fsWatch?.close();
			this.fsWatch = null;
			return;
		}
		if (!(await isValidSource(resolved))) return;
		const headerLine =
			resolved.source.kind === "file" && resolved.source.headerLine;
		if (st.ino !== this.ino || st.size < this.offset) {
			this.ino = st.ino;
			this.start = (await contentStart(path, headerLine)) ?? 0;
			this.offset = this.start;
			this.skipping = false;
			this.state = newParseState({ atStart: true, cwd: resolved.cwd ?? null });
			this.emit([gapEvent()]);
			this.watchFile();
		}
		if (headerLine && this.offset === 0) {
			const start = await contentStart(path, true);
			if (start === null) return;
			this.start = this.offset = start;
		}
		if (st.size <= this.offset) return;
		const end = Math.min(st.size, this.offset + MAX_READ);
		let buf = await readRange(path, this.offset, end);
		if (this.skipping) {
			const first = buf.indexOf(NEWLINE);
			if (first < 0) {
				this.offset += buf.length;
				return buf.length > 0 && this.offset < st.size;
			}
			this.skipping = false;
			this.offset += first + 1;
			buf = buf.subarray(first + 1);
		}
		let nl = buf.lastIndexOf(NEWLINE);
		if (nl < 0 && end < st.size) {
			buf = await readRange(
				path,
				this.offset,
				Math.min(st.size, this.offset + MAX_LIVE_LINE),
			);
			nl = buf.indexOf(NEWLINE);
			if (nl < 0 && buf.length >= MAX_LIVE_LINE) {
				this.offset += buf.length;
				this.skipping = true;
				this.emit([gapEvent()]);
				return this.offset < st.size;
			}
		}
		if (nl < 0) return;
		if (!(await isValidSource(resolved)) || this.closed) return;
		const complete = buf.subarray(0, nl + 1);
		const base = this.offset;
		this.offset += complete.length;
		const out: TranscriptEvent[] = [];
		const file = { path, ino: this.ino };
		for (const line of lines(complete, base)) {
			const events = safeParse(resolved.parse, line.text, this.state);
			this.images.add(this.agentId, file, line, this.state, events);
			out.push(...events);
		}
		this.emit(out);
		return end < st.size && this.offset < st.size;
	}

	private async poll(prime: boolean) {
		const source = this.resolved?.source;
		if (source?.kind !== "poll") return;
		try {
			const page = await (source.poll ? source.poll() : source.fetch(null));
			if (!page || this.closed) return;
			this.images.urls(this.agentId, page.events);
			const fresh: TranscriptEvent[] = [];
			for (const e of page.events) {
				const json = JSON.stringify(e);
				if (this.seen.get(e.id) === json) continue;
				this.seen.delete(e.id);
				this.seen.set(e.id, json);
				fresh.push(e);
			}
			evictOldest(this.seen, 5000);
			if (!prime && !this.closed) this.emit(fresh);
		} catch (e) {
			debugLog(`transcript poll ${this.agentId}: ${(e as Error).message}`);
		}
	}

	close() {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.fsWatch?.close();
		this.fsWatch = null;
		for (const sub of this.subs) sub.closed = true;
		this.subs.clear();
	}
}

export class TranscriptTailer {
	private readonly opts: Options;
	private readonly watchers = new Map<string, Watcher>();
	private readonly images: ImageIndex;
	tap: TranscriptTap | null = null;

	constructor(opts: TailerOptions) {
		this.opts = { ...DEFAULTS, ...opts };
		this.images = new ImageIndex(this.opts);
	}

	get watching(): number {
		return this.watchers.size;
	}

	subscribers(agentId: string): number {
		return this.watchers.get(agentId)?.subs.size ?? 0;
	}

	/** Resolve pages, attachments and search metadata against the same session as live events. */
	async resolve(agentId: string): Promise<ResolvedTranscript | null> {
		return selectSource(
			this.watchers.get(agentId)?.source,
			await this.opts.resolve(agentId),
		);
	}

	/** One page of history, newest page first. Null when the agent has no transcript. */
	async read(
		agentId: string,
		cursor?: string | null,
	): Promise<TranscriptPage | null> {
		const resolved =
			(await this.resolve(agentId)) ??
			this.watchers.get(agentId)?.source ??
			null;
		if (!resolved) return null;
		if (resolved.source.kind === "poll") {
			const page = await resolved.source.fetch(cursor ?? null);
			this.images.urls(agentId, page.events);
			return page;
		}
		return this.readFile(
			agentId,
			resolved,
			resolved.source.path,
			resolved.source.headerLine,
			cursor,
		);
	}

	/** Decodes an indexed image or document from its original transcript line. */
	async image(agentId: string, imageId: string): Promise<ImageResult> {
		const missing: ImageResult = { ok: false, reason: "not_found" };
		const resolved = await this.resolve(agentId);
		if (resolved?.source.kind === "poll")
			return (await resolved.source.image?.(imageId)) ?? missing;
		const at = this.images.get(agentId, imageId);
		if (
			!at ||
			resolved?.source.kind !== "file" ||
			resolved.source.path !== at.path
		)
			return missing;
		const st = await statOrNull(at.path);
		if (!st || st.ino !== at.ino || st.size < at.offset + at.length)
			return missing;
		if (at.length > IMAGE_LINE_MAX) return { ok: false, reason: "too_large" };
		const text = (
			await readRange(at.path, at.offset, at.offset + at.length)
		).toString("utf8");
		if (!(await isValidSource(resolved))) return missing;
		const state = newParseState({ cwd: resolved.cwd ?? null });
		safeParse(resolved.parse, text, state);
		const source = state.images.get(imageId);
		if (!source) return missing;
		let record: unknown;
		try {
			record = JSON.parse(text);
		} catch {
			return missing;
		}
		return decodeImage(walk(record, source.at), source, at.path);
	}

	private async readFile(
		agentId: string,
		resolved: ResolvedTranscript,
		path: string,
		headerLine: boolean | undefined,
		cursor: string | null | undefined,
	): Promise<TranscriptPage> {
		if (!(await isValidSource(resolved))) return { events: [], cursor: null };
		const st = await statOrNull(path);
		const start = st ? await contentStart(path, headerLine) : null;
		if (!st || start === null) return { events: [], cursor: null };
		let end: number;
		if (!cursor) end = await lastLineEnd(path, start, st.size);
		else {
			end = Number(cursor);
			if (!/^\d+$/.test(cursor) || end < start || end > st.size)
				throw new RangeError(`bad transcript cursor: ${cursor}`);
		}
		const { pageBytes, maxPageBytes, pageEvents } = this.opts;
		for (let window = pageBytes; ; ) {
			let from = Math.max(start, end - window);
			if (from > start) {
				const nl = (await readRange(path, from, end - 1)).indexOf(NEWLINE);
				if (nl < 0) {
					window *= 2;
					continue;
				}
				from += nl + 1;
			}
			const state = newParseState({
				atStart: from === start,
				cwd: resolved.cwd ?? null,
			});
			const file = { path, ino: st.ino };
			const bytes = await readRange(path, from, end);
			if (!(await isValidSource(resolved))) return { events: [], cursor: null };
			const parsed = lines(bytes, from).map((line) => {
				const events = safeParse(resolved.parse, line.text, state);
				this.images.add(agentId, file, line, state, events);
				return { offset: line.offset, events };
			});
			const total = parsed.reduce((n, l) => n + l.events.length, 0);
			if (total < pageEvents && from > start && window < maxPageBytes) {
				window *= 2;
				continue;
			}
			let kept = parsed.length;
			for (let count = 0; kept > 0; kept--) {
				const n = parsed[kept - 1]!.events.length;
				if (count > 0 && count + n > pageEvents) break;
				count += n;
			}
			const begin = kept > 0 ? (parsed[kept]?.offset ?? from) : from;
			return {
				events: dedupe(parsed.slice(kept).flatMap((l) => l.events)),
				cursor: begin > start ? String(begin) : null,
			};
		}
	}

	/** Streams live events for an agent; returns the unsubscribe function. */
	subscribe(agentId: string, fn: TranscriptListener): () => void {
		let watcher = this.watchers.get(agentId);
		if (!watcher) {
			watcher = new Watcher(agentId, this.opts, this.images, (id, events) => {
				try {
					this.tap?.(id, events);
				} catch (e) {
					debugLog(`transcript tap ${id}: ${(e as Error).message}`);
				}
			});
			this.watchers.set(agentId, watcher);
		}
		const sub = new Subscriber(fn, this.opts.queueLimit);
		watcher.subs.add(sub);
		const w = watcher;
		return () => {
			if (sub.closed) return;
			sub.closed = true;
			w.subs.delete(sub);
			if (!w.subs.size && this.watchers.get(agentId) === w) {
				w.close();
				this.watchers.delete(agentId);
			}
		};
	}

	/** Checks every watcher now instead of waiting for the poll; resolves when read. */
	async poke(agentId?: string): Promise<void> {
		const ticks: Promise<void>[] = [];
		for (const [id, w] of this.watchers)
			if (!agentId || id === agentId) ticks.push(w.ready.then(() => w.tick()));
		await Promise.all(ticks);
	}

	/** Resolves once an agent's watcher is attached (its live offset set). */
	async ready(agentId: string): Promise<void> {
		await this.watchers.get(agentId)?.ready;
	}

	/** Stops every watcher. */
	close() {
		for (const w of this.watchers.values()) w.close();
		this.watchers.clear();
	}
}

function safeParse(
	parse: ParseFn,
	text: string,
	state: ParseState,
): TranscriptEvent[] {
	try {
		return parse(text, state);
	} catch (e) {
		debugLog(`transcript parse failed: ${(e as Error).message}`);
		return [];
	}
}
