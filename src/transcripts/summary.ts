import type { ParsedPush } from "../push-frame.ts";
import {
	callLine,
	describeCall,
	editStats,
	patchTotals,
	resultFacts,
	shellCommand,
	shortPath,
	toolKind,
	toolPath,
} from "./describe.ts";
import { pulsarTool } from "./pulsar.ts";
import { cut, lineCount, obj, strOrUndef } from "./shared.ts";
import { readableToolInput, readableToolText } from "./tool-text.ts";
import {
	DETAIL_LINKS,
	DOCUMENT_MAX_BYTES,
	IMAGE_TYPES,
	type ImageSource,
	type ImageType,
	NOTICE_TEXT_CAP,
	type ParseState,
	TOOL_OUTPUT_CAP,
	type ToolDetail,
	type TranscriptEvent,
} from "./types.ts";

export { obj, shortPath };
export const str = strOrUndef;

export function jsonLines(chunk: string): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const line of chunk.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const v = JSON.parse(trimmed) as unknown;
			if (v && typeof v === "object" && !Array.isArray(v))
				out.push(v as Record<string, unknown>);
		} catch {}
	}
	return out;
}

export function toMs(value: unknown, fallback = 0): number {
	if (typeof value === "number" && Number.isFinite(value))
		return value < 1e11 ? Math.round(value * 1000) : value;
	const t = typeof value === "string" ? Date.parse(value) : NaN;
	return Number.isNaN(t) ? fallback : t;
}

/** Only display provider-supplied summaries, never encrypted or raw fields. */
export function reasoningSummary(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (!Array.isArray(value)) return "";
	return value
		.map((x) => (typeof x === "string" ? x : (str(obj(x)?.text) ?? "")))
		.filter((x) => x.trim())
		.join("\n")
		.trim();
}

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		const p = obj(part);
		if (!p) continue;
		if (typeof p.text === "string") parts.push(p.text);
		else if (p.type === "image" || p.type === "input_image")
			parts.push("[image]");
		else if (p.type === "tool_reference" && typeof p.tool_name === "string")
			parts.push(p.tool_name);
	}
	return parts.join("\n");
}

const capOutput = (text: string) =>
	text.length <= TOOL_OUTPUT_CAP
		? { text, truncated: false }
		: { text: text.slice(0, TOOL_OUTPUT_CAP), truncated: true };

export const stripTags = (text: string) =>
	text.replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?>/gi, "");

export const pushEvent = (
	base: { id: string; ts: number; sidechain?: string },
	p: ParsedPush,
): TranscriptEvent => {
	const op = p.sender === "operator";
	return {
		...base,
		role: op ? "user" : "peer",
		kind: op ? "text" : "peer",
		text: p.body,
		from: p.from,
		pulsar: {
			sender: p.sender,
			...(p.messageId && { messageId: p.messageId }),
			...(p.machine && { machine: p.machine }),
			...(p.attempt && { attempt: p.attempt }),
		},
	};
};

export const backgroundJob = (
	base: Pick<TranscriptEvent, "id" | "ts">,
	summary: string,
	status: string,
	body: string,
): TranscriptEvent => ({
	...base,
	role: "system",
	kind: "system",
	subtype: "task",
	notice: { type: "background_job", summary, status },
	text:
		body.length > NOTICE_TEXT_CAP
			? `${body.slice(0, NOTICE_TEXT_CAP)}\n…`
			: body,
});

const oneLine = (text: string, max = 80) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const SHELL = new Set(["bash", "shell", "exec_command", "local_shell"]);

export function parseArgs(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return value;
	}
}

export function summarizeCall(
	name: string,
	input: unknown,
	cwd: string | null,
): string {
	const lower = name.toLowerCase();
	const args = obj(input) ?? {};
	const path = toolPath(input);
	const p = path ? shortPath(path, cwd) : "";
	if ((lower === "edit" || lower === "multiedit") && p) {
		const { added, removed } = editStats(input);
		return `Edited ${p} +${added} −${removed}`;
	}
	if (lower === "write" && p) {
		const n = lineCount(args.content);
		return `Wrote ${p} (${n} ${n === 1 ? "line" : "lines"})`;
	}
	if (SHELL.has(lower)) {
		const text = shellCommand(input);
		if (text) return `Ran \`${oneLine(text)}\``;
	}
	if (lower === "apply_patch") {
		const patch = typeof input === "string" ? input : (str(args.input) ?? "");
		const { files, added, removed } = patchTotals(patch);
		if (files.length > 1)
			return `Patched ${files.length} files +${added} −${removed}`;
		const one = files[0] ? shortPath(files[0].path, cwd) : "files";
		return `Edited ${one} +${added} −${removed}`;
	}
	if (lower === "grep" || lower === "glob") {
		const pattern = str(args.pattern);
		if (pattern) return `Searched ${oneLine(pattern, 60)}`;
	}
	if (lower === "agent" || lower === "task") {
		const what = str(args.description) ?? str(args.name);
		if (what) return `Subagent: ${oneLine(what, 60)}`;
	}
	if (lower === "webfetch" || lower === "web_fetch") {
		const url = str(args.url);
		if (url) return `Fetched ${oneLine(url, 80)}`;
	}
	return callLine(describeCall(name, input, { cwd }));
}

function exitCode(output: string): number | null {
	const m =
		/(?:exit code|exited with code|Exit code:?)\s*(-?\d+)/i.exec(output) ??
		/"exit_code"\s*:\s*(-?\d+)/.exec(output);
	return m ? Number(m[1]) : null;
}

const EXIT_MARKER =
	/^\W*(?:(?:process|command) )?(?:exit(?:ed)?(?: with)?(?: code| status)?|return ?code)\W*-?\d+\W*$/i;

/**
 * The exit code of a finished shell call, read from its first and last line.
 * A line that holds only the code counts even when the harness reports "no
 * error" for every finished call. Prose that mentions a code counts only when
 * it does not contradict the harness.
 */
function shellExitCode(
	output: string,
	isError: boolean | undefined,
): number | null {
	const rows = output.trim().split("\n");
	const edges = [rows[0] ?? "", rows.at(-1) ?? ""];
	const agrees = (code: number) =>
		isError === undefined || (code !== 0) === isError;
	const codes = (lines: string[]) =>
		lines.map(exitCode).filter((code) => code !== null);
	const marked = codes(edges.filter((row) => EXIT_MARKER.test(row)));
	return marked.find(agrees) ?? marked[0] ?? codes(edges).find(agrees) ?? null;
}

function summarizeResult(
	name: string,
	callSummary: string,
	output: string,
	isError: boolean | undefined,
	detail?: ToolDetail,
): string {
	if (detail?.denied || detail?.interrupted || detail?.timedOutMs)
		return [callSummary, ...resultFacts(toolKind(name), detail, isError)].join(
			" · ",
		);
	if (SHELL.has(name.toLowerCase())) {
		const code = shellExitCode(output, isError);
		if (code !== null) return `${callSummary} · exit ${code}`;
		if (isError === true) return `${callSummary} · failed`;
		if (isError === false) return `${callSummary} · exit 0`;
		return callSummary;
	}
	if (isError) return `${callSummary} · error`;
	const facts = resultFacts(toolKind(name), detail, isError);
	return facts.length ? [callSummary, ...facts].join(" · ") : callSummary;
}

const DENIED =
	/^(?:<tool_use_error>)?\s*(?:The user doesn't want to proceed with this tool use|Permission to use \S+ (?:has been|was) denied|The user (?:rejected|denied) |Tool use (?:was )?(?:rejected|denied))/i;
const INTERRUPTED = /^\[Request interrupted by user|^Interrupted by user/i;
const TIMED_OUT = /^Command timed out after (\d+(?:\.\d+)?)\s*(ms|s|m|min)\b/i;
const BACKGROUND = /^(?:Command )?running in background with ID:\s*(\S+)/i;

function webLinks(output: string): ToolDetail["links"] {
	const m = /Links:\s*(\[[\s\S]*?\])\s*(?:\n|$)/.exec(output);
	if (!m) return undefined;
	try {
		const list = JSON.parse(m[1]!) as unknown;
		if (!Array.isArray(list)) return undefined;
		return links(list);
	} catch {
		return undefined;
	}
}

export function links(list: unknown[]): ToolDetail["links"] {
	const out: NonNullable<ToolDetail["links"]> = [];
	for (const item of list) {
		const o = obj(item);
		const url = str(o?.url);
		if (!url || !/^https?:\/\//i.test(url)) continue;
		out.push({
			title: cut((str(o?.title) ?? url).replace(/^#+\s*/, ""), 120),
			url: cut(url, 300),
		});
		if (out.length >= DETAIL_LINKS) break;
	}
	return out;
}

function answerPairs(output: string): ToolDetail["answers"] {
	const out: NonNullable<ToolDetail["answers"]> = [];
	for (const m of output.matchAll(/"([^"]{1,400})"="([^"]{0,400})"/g)) {
		out.push({ question: cut(m[1]!, 200), answer: cut(m[2]!, 200) });
		if (out.length >= 5) break;
	}
	return out.length ? out : undefined;
}

const nonEmpty = (text: string) =>
	text.split("\n").filter((l) => l.trim()).length;

export function toolDetail(
	name: string,
	output: string,
	isError: boolean | undefined,
	extra: ToolDetail = {},
): ToolDetail | undefined {
	const kind = toolKind(name);
	const d: ToolDetail = {};
	const head = output.slice(0, 600);
	if (DENIED.test(head)) d.denied = true;
	else if (INTERRUPTED.test(head.trim())) d.interrupted = true;
	const timeout = kind === "shell" ? TIMED_OUT.exec(head.trimStart()) : null;
	if (timeout) {
		const n = Number(timeout[1]);
		const unit = timeout[2]!.toLowerCase();
		let ms = n * 60_000;
		if (unit === "ms") ms = n;
		else if (unit === "s") ms = n * 1000;
		d.timedOutMs = Math.round(ms);
	}
	const bg = kind === "shell" ? BACKGROUND.exec(head.trimStart()) : null;
	if (bg) d.background = cut(bg[1]!, 80);
	if (kind === "shell") {
		const code = shellExitCode(output, isError);
		if (code !== null) d.exitCode = code;
		d.lines = nonEmpty(output);
	} else if (!isError) {
		if (kind === "read")
			d.lines = output
				.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
				.replace(/\n$/, "")
				.split("\n").length;
		else if (kind === "search" || kind === "list") {
			const found = /^Found (\d+) (?:files?|matches|match)/i.exec(output);
			if (found) d.count = Number(found[1]);
			else if (
				/^No (?:matches|files|results) found/i.test(output.trim()) ||
				!output.trim()
			)
				d.count = 0;
			else d.count = nonEmpty(output);
		} else if (kind === "websearch") {
			const l = webLinks(output);
			if (l) d.links = l;
		} else if (kind === "question") {
			const a = answerPairs(output);
			if (a) d.answers = a;
		} else if (kind === "tools") d.lines = nonEmpty(output);
	}
	for (const [k, v] of Object.entries(extra))
		if (v !== undefined) (d as Record<string, unknown>)[k] = v;
	if (
		d.edits &&
		(isError ||
			d.denied ||
			d.interrupted ||
			d.timedOutMs !== undefined ||
			(d.exitCode ?? 0) !== 0)
	)
		delete d.edits;
	return Object.keys(d).length ? d : undefined;
}

export const MAX_PENDING_CALLS = 256;

export function callEvent(
	state: ParseState,
	base: Omit<TranscriptEvent, "kind" | "role" | "text" | "tool">,
	name: string,
	callId: string,
	input: unknown,
): TranscriptEvent {
	const args = obj(input);
	if (
		args &&
		(Object.hasOwn(args, "sourceProof") ||
			Object.hasOwn(args, "_pulsarKilo") ||
			Object.hasOwn(args, "_pulsarQwen")) &&
		pulsarTool(name)
	) {
		const {
			sourceProof: _proof,
			_pulsarKilo: _scope,
			_pulsarQwen: _qwen,
			...visible
		} = args;
		input = visible;
	}
	input = readableToolInput(input);
	const event: TranscriptEvent = {
		...base,
		role: "assistant",
		kind: "tool_call",
		text: "",
		tool: {
			name,
			callId,
			input,
			summary: summarizeCall(name, input, state.cwd),
		},
	};
	state.calls.set(callId, { name, input, event });
	if (state.calls.size > MAX_PENDING_CALLS) {
		const oldest = state.calls.keys().next().value;
		if (oldest !== undefined) state.calls.delete(oldest);
	}
	return event;
}

export function resultEvents(
	state: ParseState,
	base: Omit<TranscriptEvent, "kind" | "role" | "text" | "tool">,
	callId: string,
	output: string,
	isError: boolean | undefined,
	fallbackName?: string,
	extra?: ToolDetail,
): TranscriptEvent[] {
	const pending = state.calls.get(callId);
	state.calls.delete(callId);
	const name = pending?.name ?? fallbackName ?? "tool";
	output = readableToolText(output);
	const capped = capOutput(output);
	const detail = toolDetail(name, output, isError, extra);
	const summary = pending
		? summarizeResult(
				name,
				pending.event.tool?.summary ?? name,
				output,
				isError,
				detail,
			)
		: undefined;
	const shared = {
		...(isError !== undefined && { isError }),
		...(summary && { summary }),
		...(detail && { detail }),
	};
	const result: TranscriptEvent = {
		...base,
		role: "tool",
		kind: "tool_result",
		text: capped.text,
		tool: {
			name,
			callId,
			...shared,
			...(capped.truncated && { truncated: true }),
		},
	};
	if (!pending?.event.tool) return [result];
	return [
		{
			...pending.event,
			tool: { ...pending.event.tool, ...shared, done: true },
		},
		result,
	];
}

function imageType(value: unknown): ImageType | null {
	if (typeof value !== "string") return null;
	const t = value.trim().toLowerCase();
	const type = t === "image/jpg" ? "image/jpeg" : t;
	return (IMAGE_TYPES as readonly string[]).includes(type)
		? (type as ImageType)
		: null;
}

export function base64Bytes(text: string, from = 0): number {
	let end = text.length;
	while (end > from && /[=\s]/.test(text[end - 1]!)) end--;
	return Math.floor(((end - from) * 3) / 4);
}

export function dataUrl(
	value: string,
): { mediaType: ImageType; start: number } | null {
	if (!value.startsWith("data:")) return null;
	const comma = value.indexOf(",");
	if (comma < 0 || comma > 200) return null;
	const header = value.slice(5, comma).split(";");
	if (!header.slice(1).includes("base64")) return null;
	const mediaType = imageType(header[0]);
	return mediaType ? { mediaType, start: comma + 1 } : null;
}

const BLOB_REF = /^blob:sha256:([0-9a-f]{64})$/;

export function blobHash(value: unknown): string | null {
	return typeof value === "string" ? (BLOB_REF.exec(value)?.[1] ?? null) : null;
}

export interface FoundImage {
	digest?: string;
	source: ImageSource;
	bytes?: number;
}

export function partImage(
	part: unknown,
	at: Array<string | number>,
): FoundImage | null {
	const p = obj(part);
	if (!p) return null;
	if (p.type === "image") {
		const source = obj(p.source);
		if (source) {
			if (source.type !== "base64" || typeof source.data !== "string")
				return null;
			const mediaType = imageType(source.media_type);
			return mediaType
				? {
						source: {
							mediaType,
							at: [...at, "source", "data"],
							encoding: "base64",
						},
						bytes: base64Bytes(source.data),
					}
				: null;
		}
		const mediaType = imageType(p.mimeType ?? p.mediaType);
		if (!mediaType || typeof p.data !== "string") return null;
		if (blobHash(p.data))
			return { source: { mediaType, at: [...at, "data"], encoding: "blob" } };
		if (p.data.startsWith("blob:")) return null;
		return {
			source: { mediaType, at: [...at, "data"], encoding: "base64" },
			bytes: base64Bytes(p.data),
		};
	}
	if (p.type === "input_image" || p.type === "image_url") {
		const field = p.image_url === undefined ? "imageUrl" : "image_url";
		const raw = p[field];
		const url = typeof raw === "string" ? raw : str(obj(raw)?.url);
		const key = typeof raw === "string" ? [field] : [field, "url"];
		const parsed = url ? dataUrl(url) : null;
		if (!url || !parsed) return null;
		return {
			source: {
				mediaType: parsed.mediaType,
				at: [...at, ...key],
				encoding: "data-url",
			},
			bytes: base64Bytes(url, parsed.start),
		};
	}
	return null;
}

function pdfPages(base64: string): number | undefined {
	if (base64Bytes(base64) > DOCUMENT_MAX_BYTES) return undefined;
	const text = Buffer.from(base64, "base64").toString("latin1");
	if (!text.startsWith("%PDF-")) return undefined;
	const n = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
	return n > 0 ? n : undefined;
}

export interface FoundDocument extends FoundImage {
	name?: string;
	pages?: number;
}

export function partDocument(
	part: unknown,
	at: Array<string | number>,
): FoundDocument | null {
	const p = obj(part);
	const source = obj(p?.source);
	if (p?.type !== "document" || !source) return null;
	if (source.type !== "base64" || typeof source.data !== "string") return null;
	if (str(source.media_type)?.toLowerCase() !== "application/pdf") return null;
	const pages = pdfPages(source.data);
	return {
		source: {
			mediaType: "application/pdf",
			at: [...at, "source", "data"],
			encoding: "base64",
		},
		bytes: base64Bytes(source.data),
		...(pages ? { pages } : {}),
	};
}

function collectContent<T>(
	content: unknown,
	at: Array<string | number>,
	pick: (part: unknown, path: Array<string | number>) => T | null,
): T[] {
	if (!Array.isArray(content)) return [];
	const out: T[] = [];
	content.forEach((part, i) => {
		const found = pick(part, [...at, i]);
		if (found) out.push(found);
	});
	return out;
}

function attachMedia<F extends FoundImage, Out>(
	state: ParseState,
	event: TranscriptEvent | undefined,
	found: F[],
	prefix: "doc" | "img",
	build: (id: string, f: F) => Out,
): Out[] | undefined {
	if (!event || found.length === 0) return undefined;
	return found.map((f, n) => {
		const id = `${event.id}#${prefix}${n}${f.digest ? `-${f.digest}` : ""}`;
		state.images.set(id, f.source);
		return build(id, f);
	});
}

export function contentDocuments(
	content: unknown,
	at: Array<string | number>,
): FoundDocument[] {
	return collectContent(content, at, partDocument);
}

export function attachDocuments(
	state: ParseState,
	event: TranscriptEvent | undefined,
	found: FoundDocument[],
	name?: string,
): void {
	const docs = attachMedia(state, event, found, "doc", (id, f) => {
		const label = f.name ?? name;
		return {
			id,
			mediaType: "application/pdf" as const,
			url: "",
			...(label ? { name: label.slice(0, 200) } : {}),
			...(f.bytes !== undefined ? { bytes: f.bytes } : {}),
			...(f.pages ? { pages: f.pages } : {}),
		};
	});
	if (docs && event) event.documents = docs;
}

export function contentImages(
	content: unknown,
	at: Array<string | number>,
): FoundImage[] {
	return collectContent(content, at, partImage);
}

export function attachImages(
	state: ParseState,
	event: TranscriptEvent | undefined,
	found: FoundImage[],
): void {
	const images = attachMedia(state, event, found, "img", (id, f) => ({
		id,
		mediaType: f.source.mediaType as ImageType,
		url: "",
		...(f.bytes !== undefined ? { bytes: f.bytes } : {}),
	}));
	if (images && event) event.images = images;
}
