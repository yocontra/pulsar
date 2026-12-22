import { type FSWatcher, type Stats, watch } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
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

export interface ResolvedTranscript {
	source: TranscriptSource;
	parse: ParseFn;
	cwd?: string | null;
	turnFailed?: (tail: string) => boolean;
}

const err = (e: unknown) => (e as Error).message;

const selectSource = (
	cur: ResolvedTranscript | null | undefined,
	next: ResolvedTranscript | null,
): ResolvedTranscript | null =>
	cur?.source.kind === "file" &&
	next?.source.kind === "file" &&
	next.source.guess &&
	next.source.path !== cur.source.path
		? cur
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

async function readHandle(fh: FileHandle, start: number, end: number) {
	const len = Math.max(0, end - start);
	const buf = Buffer.alloc(len);
	let done = 0;
	while (done < len) {
		const { bytesRead } = await fh.read(buf, done, len - done, start + done);
		if (bytesRead <= 0) break;
		done += bytesRead;
	}
	return done === len ? buf : buf.subarray(0, done);
}

async function readRange(path: string, start: number, end: number) {
	if (end <= start) return Buffer.alloc(0);
	const fh = await open(path, "r");
	try {
		return await readHandle(fh, start, end);
	} finally {
		await fh.close();
	}
}

// `held` starts at `at`. A short read means the file was cut there, so the bytes
// after it no longer exist.
async function prependRange(
	fh: FileHandle,
	start: number,
	at: number,
	held: Buffer,
) {
	const added = await readHandle(fh, start, at);
	return added.length < at - start ? added : Buffer.concat([added, held]);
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

async function contentStart(path: string, headerLine?: boolean) {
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

async function lastLineEnd(path: string, floor: number, end: number) {
	for (let hi = end, w = 4096; hi > floor; w = Math.min(w * 2, MAX_READ)) {
		const lo = Math.max(floor, hi - w);
		const nl = (await readRange(path, lo, hi)).lastIndexOf(NEWLINE);
		if (nl >= 0) return lo + nl + 1;
		hi = lo;
	}
	return floor;
}

type Line = { offset: number; length: number; text: string };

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

type ImageLocation = {
	path: string;
	ino: number;
	offset: number;
	length: number;
};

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

const fail = (
	reason: "not_found" | "too_large" | "unsupported",
): ImageResult => ({
	ok: false,
	reason,
});

async function decodeImage(
	value: unknown,
	source: ImageSource,
	transcript: string,
): Promise<ImageResult> {
	if (source.encoding === "acp-media") {
		const data = await readAcpMedia(transcript, value);
		if (!data) return fail("not_found");
		const mt =
			source.mediaType === "application/pdf" && isAcpPdf(data)
				? "application/pdf"
				: sniffImage(data);
		return mt && mt === source.mediaType
			? { ok: true, mediaType: mt, data }
			: fail("unsupported");
	}
	if (typeof value !== "string") return fail("not_found");
	if (source.mediaType === "application/pdf") {
		if (source.encoding !== "base64") return fail("unsupported");
		if (base64Bytes(value) > DOCUMENT_MAX_BYTES) return fail("too_large");
		const pdf = Buffer.from(value, "base64");
		return pdf.subarray(0, 5).toString("latin1") === "%PDF-"
			? { ok: true, mediaType: "application/pdf", data: pdf }
			: fail("unsupported");
	}
	let data: Buffer;
	if (source.encoding === "blob") {
		const hash = blobHash(value);
		const file = hash ? await blobFile(transcript, hash) : null;
		const st = file ? await statOrNull(file) : null;
		if (!file || !st) return fail("not_found");
		if (st.size > IMAGE_MAX_BYTES) return fail("too_large");
		data = await readRange(file, 0, st.size);
	} else {
		let start = 0;
		if (source.encoding === "data-url") {
			const parsed = dataUrl(value);
			if (!parsed) return fail("unsupported");
			start = parsed.start;
		}
		if (base64Bytes(value, start) > IMAGE_MAX_BYTES) return fail("too_large");
		data = Buffer.from(start ? value.slice(start) : value, "base64");
	}
	if (data.length > IMAGE_MAX_BYTES) return fail("too_large");
	const mt = sniffImage(data);
	return mt ? { ok: true, mediaType: mt, data } : fail("unsupported");
}

let gapSeq = 0;

export const gapEvent = (): TranscriptEvent => ({
	id: `gap:${Date.now().toString(36)}:${++gapSeq}`,
	ts: Date.now(),
	role: "system",
	kind: "system",
	text: "gap",
});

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
			debugLog(`transcript listener threw: ${err(e)}`);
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
	get source() {
		return this.resolved;
	}
	private path: string | null = null;
	private ino = -1;
	private start = 0;
	private offset = 0;
	private skipping = false;
	private state = newParseState();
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
			const src = this.resolved?.source;
			const ms =
				src?.kind === "poll" ? (src.intervalMs ?? opts.pollMs) : opts.pollMs;
			this.timer = setInterval(() => void this.tick(), ms);
			this.timer.unref?.();
		});
	}

	private stopWatch() {
		this.fsWatch?.close();
		this.fsWatch = null;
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
			debugLog(`transcript resolve ${this.agentId} failed: ${err(e)}`);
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
		if (next && next.source.kind !== "poll")
			await this.bindFile(next, fromEnd, false);
	}

	private async prime(resolved: ResolvedTranscript) {
		const path = this.path!;
		let from = Math.max(this.start, this.offset - this.opts.pageBytes);
		let held: Buffer | null = null;
		if (from > this.start) {
			held = await readRange(path, from, this.offset);
			const nl = held.indexOf(NEWLINE);
			held = held.subarray(nl >= 0 ? nl + 1 : held.length);
			from = nl >= 0 ? from + nl + 1 : this.offset;
		}
		this.state = newParseState({
			atStart: from === this.start,
			cwd: resolved.cwd ?? null,
		});
		try {
			held ??= await readRange(path, from, this.offset);
			const text = held.toString("utf8");
			if (text && (await isValidSource(resolved)))
				resolved.parse(text, this.state);
		} catch (e) {
			debugLog(`transcript prime ${path}: ${err(e)}`);
		}
		this.state.images.clear();
	}

	private watchFile() {
		this.stopWatch();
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
			debugLog(`transcript tick ${this.agentId}: ${err(e)}`);
		}
	}

	private async readFile(resolved: ResolvedTranscript) {
		const path = this.path!;
		const st = await statOrNull(path);
		if (!st) {
			this.resolved = null;
			this.stopWatch();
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
		if (nl < 0 || !(await isValidSource(resolved)) || this.closed) return;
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
			debugLog(`transcript poll ${this.agentId}: ${err(e)}`);
		}
	}

	close() {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.stopWatch();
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

	get watching() {
		return this.watchers.size;
	}

	subscribers(agentId: string) {
		return this.watchers.get(agentId)?.subs.size ?? 0;
	}

	async resolve(agentId: string): Promise<ResolvedTranscript | null> {
		return selectSource(
			this.watchers.get(agentId)?.source,
			await this.opts.resolve(agentId),
		);
	}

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
		const base = resolved.source.historyBase;
		if (base && cursor?.startsWith("base:")) {
			const prefix = await base();
			const offset = cursor.slice(5);
			if (!prefix || !/^\d+$/.test(offset) || Number(offset) > prefix.end)
				throw new RangeError("bad history cursor");
			const older = await this.readFile(
				agentId,
				resolved,
				prefix.path,
				false,
				offset,
			);
			if (older.cursor) older.cursor = `base:${older.cursor}`;
			return older;
		}
		const page = await this.readFile(
			agentId,
			resolved,
			resolved.source.path,
			resolved.source.headerLine,
			cursor,
		);
		if (base && !page.cursor) {
			const prefix = await base();
			if (prefix) page.cursor = `base:${prefix.end}`;
		}
		return page;
	}

	async image(agentId: string, imageId: string): Promise<ImageResult> {
		const missing = fail("not_found");
		const resolved = await this.resolve(agentId);
		if (resolved?.source.kind === "poll")
			return (await resolved.source.image?.(imageId)) ?? missing;
		const at = this.images.get(agentId, imageId);
		if (
			!at ||
			resolved?.source.kind !== "file" ||
			(resolved.source.path !== at.path &&
				(await resolved.source.historyBase?.())?.path !== at.path)
		)
			return missing;
		const st = await statOrNull(at.path);
		if (!st || st.ino !== at.ino || st.size < at.offset + at.length)
			return missing;
		if (at.length > IMAGE_LINE_MAX) return fail("too_large");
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
		const empty: TranscriptPage = { events: [], cursor: null };
		if (!(await isValidSource(resolved))) return empty;
		const st = await statOrNull(path);
		const start = st ? await contentStart(path, headerLine) : null;
		if (!st || start === null) return empty;
		let end: number;
		if (!cursor) end = await lastLineEnd(path, start, st.size);
		else {
			end = Number(cursor);
			if (!/^\d+$/.test(cursor) || end < start || end > st.size)
				throw new RangeError(`bad transcript cursor: ${cursor}`);
		}
		// One handle for the whole page: a file that replaces this one while the
		// window grows must not be joined to the bytes already read.
		const fh = await open(path, "r");
		try {
			return await this.readPage(
				fh,
				agentId,
				resolved,
				{ path, ino: st.ino },
				start,
				end,
				!cursor,
			);
		} finally {
			await fh.close();
		}
	}

	private async readPage(
		fh: FileHandle,
		agentId: string,
		resolved: ResolvedTranscript,
		file: { path: string; ino: number },
		start: number,
		end: number,
		latest: boolean,
	): Promise<TranscriptPage> {
		const { pageBytes, maxPageBytes } = this.opts;
		// The initial render only needs the latest turns. Keep bulk pages for
		// explicit scrollback and preserve caller-specified smaller limits.
		const pageEvents = latest
			? Math.min(60, this.opts.pageEvents)
			: this.opts.pageEvents;
		let held: Buffer = Buffer.alloc(0);
		let heldFrom = end;
		for (let window = pageBytes; ; ) {
			let from = Math.max(start, end - window);
			held = await prependRange(fh, from, heldFrom, held);
			heldFrom = from;
			if (from > start) {
				const nl = held.subarray(0, end - 1 - from).indexOf(NEWLINE);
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
			const bytes = held.subarray(from - heldFrom);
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

	subscribe(agentId: string, fn: TranscriptListener): () => void {
		let watcher = this.watchers.get(agentId);
		if (!watcher) {
			watcher = new Watcher(agentId, this.opts, this.images, (id, events) => {
				try {
					this.tap?.(id, events);
				} catch (e) {
					debugLog(`transcript tap ${id}: ${err(e)}`);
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

	async poke(agentId?: string) {
		const ticks: Promise<void>[] = [];
		for (const [id, w] of this.watchers)
			if (!agentId || id === agentId) ticks.push(w.ready.then(() => w.tick()));
		await Promise.all(ticks);
	}

	async ready(agentId: string) {
		await this.watchers.get(agentId)?.ready;
	}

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
		debugLog(`transcript parse failed: ${err(e)}`);
		return [];
	}
}
