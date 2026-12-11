export type TranscriptRole = "user" | "assistant" | "tool" | "system" | "peer";

export type TranscriptKind =
	| "text"
	| "thinking"
	| "tool_call"
	| "tool_result"
	| "peer"
	| "system";

export interface TranscriptTool {
	title?: string;
	protocolKind?: string;
	name: string;
	callId: string;
	input?: unknown;
	isError?: boolean;
	summary?: string;
	truncated?: boolean;
	done?: boolean;
	cwd?: string;
	detail?: ToolDetail;
}

export function toolSucceeded(tool: TranscriptTool) {
	const d = tool.detail;
	return (
		!tool.isError &&
		!d?.denied &&
		!d?.interrupted &&
		d?.timedOutMs === undefined &&
		(d?.exitCode ?? 0) === 0
	);
}

export const DETAIL_LINKS = 10;

export interface RecordedEdit {
	path: string;
	status: "added" | "modified" | "deleted" | "moved";
	oldPath?: string;
	patch?: string;
}

export interface ToolDetail {
	spawnedChildKey?: string;
	edits?: RecordedEdit[];
	exitCode?: number;
	interrupted?: boolean;
	denied?: boolean;
	background?: string;
	timedOutMs?: number;
	lines?: number;
	count?: number;
	links?: Array<{ title: string; url: string }>;
	answers?: Array<{ question: string; answer: string }>;
}

export type TranscriptSubtype =
	| "interrupted"
	| "turn_error"
	| "compacted"
	| "task"
	| "command"
	| "shell"
	| "hidden";

export const IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export type DocumentType = "application/pdf";

export const DOCUMENT_MAX_BYTES = 32 * 1024 * 1024;

export type MediaType = ImageType | DocumentType;

export interface TranscriptDocument {
	id: string;
	mediaType: DocumentType;
	url: string;
	name?: string;
	bytes?: number;
	pages?: number;
}

export interface TranscriptImage {
	id: string;
	mediaType: ImageType;
	url: string;
	bytes?: number;
}

export type ImageResult =
	| { ok: true; mediaType: MediaType; data: Buffer }
	| { ok: false; reason: "not_found" | "too_large" | "unsupported" };

export interface ImageSource {
	mediaType: MediaType;
	at: Array<string | number>;
	encoding: "base64" | "data-url" | "blob" | "acp-media";
}

export interface TranscriptTodo {
	text: string;
	status: "done" | "active" | "todo" | "cancelled";
	priority?: "high" | "medium" | "low";
}

export interface TranscriptEvent {
	id: string;
	ts: number;
	role: TranscriptRole;
	kind: TranscriptKind;
	compactionSummary?: string;
	compactionError?: string;
	text: string;
	tool?: TranscriptTool;
	checklist?: TranscriptTodo[];
	checklistOmitted?: number;
	model?: string;
	from?: string;
	senderAddress?: string;
	relatedChildKey?: string;
	pulsar?: TranscriptPush;
	sidechain?: string;
	images?: TranscriptImage[];
	documents?: TranscriptDocument[];
	subtype?: TranscriptSubtype;
	notice?: TranscriptNotice;
}

export interface TranscriptPush {
	sender: "operator" | "app" | "agent";
	messageId?: string;
	machine?: string;
	attempt?: number;
}

export const NOTICE_COLORS = [
	"red",
	"blue",
	"green",
	"yellow",
	"purple",
	"orange",
	"pink",
	"cyan",
] as const;

export type NoticeColor = (typeof NOTICE_COLORS)[number];

export interface TranscriptNotice {
	type: string;
	color?: NoticeColor;
	summary?: string;
	status?: string;
}

export const NOTICE_TEXT_CAP = 16_384;

export const TOOL_OUTPUT_CAP = 4096;

export interface PendingCall {
	name: string;
	input: unknown;
	event: TranscriptEvent;
}

export interface ParseState {
	atStart: boolean;
	cwd: string | null;
	calls: Map<string, PendingCall>;
	flags: Record<string, unknown>;
	images: Map<string, ImageSource>;
}

export function newParseState(
	opts: { atStart?: boolean; cwd?: string | null } = {},
): ParseState {
	return {
		atStart: opts.atStart ?? false,
		cwd: opts.cwd ?? null,
		calls: new Map(),
		flags: {},
		images: new Map(),
	};
}

export interface TranscriptPage {
	events: TranscriptEvent[];
	cursor: string | null;
}

export type TranscriptSource =
	| {
			kind: "file";
			path: string;
			headerLine?: boolean;
			validate?: () => Promise<boolean>;
			guess?: boolean;
	  }
	| {
			kind: "poll";
			intervalMs?: number;
			fetch(cursor: string | null): Promise<TranscriptPage>;
			poll?(): Promise<TranscriptPage | null>;
			image?(id: string): Promise<ImageResult>;
	  };

export interface TranscriptSupport<A> {
	locate(agent: A): TranscriptSource | null | Promise<TranscriptSource | null>;
	needsSession?: boolean;
	parse(chunk: string, state: ParseState): TranscriptEvent[];
	turnFailed?(tail: string): boolean;
}
