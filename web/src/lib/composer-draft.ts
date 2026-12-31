import type { AgentRow, AttachmentSaved } from "../api/types.ts";
import { batch, signal } from "../base/signals.ts";
import { attachedLine } from "./attachments.ts";
import { can } from "./store.ts";

export interface DraftFile {
	key: string;
	file?: File;
	name: string;
	size: number;
	image: boolean;
	preview: string | null;
	state: "preparing" | "uploading" | "done" | "failed";
	progress: number;
	error: string | null;
	saved: AttachmentSaved | null;
	abort?: AbortController | null;
}

type SavedDraft = {
	revision: string;
	text: string;
	files: AttachmentSaved[];
	unfinished?: Pick<DraftFile, "key" | "name" | "size" | "image">[];
	mentions: string[];
	asText: boolean;
};

const prefix = "pulsar:draft:";
const selectorDrafts = new Map<string, SavedDraft>();
const submitted = new Map<string, SavedDraft>();
const uploadingDrafts = new Map<string, ComposerDraft>();
let nextRevision = 0;

function read(key: string): SavedDraft | null {
	if (key.startsWith("selector:")) return selectorDrafts.get(key) ?? null;
	try {
		const value = sessionStorage.getItem(prefix + key);
		const draft = value ? (JSON.parse(value) as SavedDraft) : null;
		return draft &&
			typeof draft.text === "string" &&
			Array.isArray(draft.files) &&
			Array.isArray(draft.mentions)
			? draft
			: null;
	} catch {
		return null;
	}
}

function write(key: string, draft: SavedDraft | null) {
	if (key.startsWith("selector:")) {
		if (draft) selectorDrafts.set(key, draft);
		else selectorDrafts.delete(key);
	} else if (draft) sessionStorage.setItem(prefix + key, JSON.stringify(draft));
	else sessionStorage.removeItem(prefix + key);
}

export class ComposerDraft {
	readonly files = signal<DraftFile[]>([]);
	readonly mentions = signal<string[]>([]);
	readonly asText = signal(false);

	text: string;
	private revision = "";
	private content = "";
	private detached = false;
	private kept = true;
	private storageKey: string;

	static open(storageKey: string, legacyKey: string | null) {
		return (
			uploadingDrafts.get(storageKey) ??
			new ComposerDraft(storageKey, legacyKey)
		);
	}

	constructor(storageKey: string, legacyKey: string | null) {
		this.storageKey = storageKey;
		const saved = read(storageKey);
		this.detached = !!saved && submitted.has(saved.revision);
		this.text = this.detached
			? ""
			: (saved?.text ?? (legacyKey && takeKeptDraft(legacyKey)) ?? "");
		if (saved && !this.detached) this.restore(saved);
	}

	private saveFiles(files: DraftFile[]) {
		this.files.value = files;
		if (files.some((file) => file.file && !file.saved)) {
			uploadingDrafts.set(this.storageKey, this);
		} else if (uploadingDrafts.get(this.storageKey) === this) {
			uploadingDrafts.delete(this.storageKey);
		}
		this.checkpoint();
	}

	private restore(saved: SavedDraft) {
		this.text = saved.text;
		this.revision = saved.revision;
		this.files.value = [
			...saved.files.map(
				(file, index): DraftFile => ({
					key: `${saved.revision}-${index}`,
					name: file.name,
					size: file.size,
					image: file.type.startsWith("image/"),
					preview: null,
					state: "done",
					progress: 1,
					error: null,
					saved: file,
				}),
			),
			...(saved.unfinished ?? []).map(
				(file): DraftFile => ({
					...file,
					preview: null,
					state: "failed",
					progress: 0,
					error: "Remove the interrupted attachment and choose the file again.",
					saved: null,
				}),
			),
		];
		this.mentions.value = saved.mentions;
		this.asText.value = saved.asText;
		this.content = JSON.stringify(this.snapshot());
	}

	private snapshot() {
		return {
			text: this.text,
			files: this.ready(),
			unfinished: this.files
				.peek()
				.filter((f) => !f.saved)
				.map(({ key, name, size, image }) => ({ key, name, size, image })),
			mentions: this.mentions.peek(),
			asText: this.asText.peek(),
		};
	}

	checkpoint(): { revision: string; saved: boolean } {
		try {
			const snapshot = this.snapshot();
			if (this.detached && !snapshot.text.trim() && !this.files.peek().length) {
				return { revision: "", saved: true };
			}
			this.detached = false;
			const content = JSON.stringify(snapshot);
			if (this.content === content && this.kept)
				return { revision: this.revision, saved: true };
			if (this.content !== content) {
				this.content = content;
				this.revision = `${performance.timeOrigin}:${++nextRevision}`;
			}
			write(
				this.storageKey,
				snapshot.text || snapshot.files.length || snapshot.unfinished.length
					? { ...snapshot, revision: this.revision }
					: null,
			);
			this.kept = true;
			return { revision: this.revision, saved: true };
		} catch {
			this.kept = false;
			return { revision: this.revision, saved: false };
		}
	}

	detach() {
		submitted.set(this.revision, {
			...this.snapshot(),
			revision: this.revision,
		});
		this.detached = true;
		this.content = "";
		this.text = "";
	}

	// Puts a sent message back in the draft, in front of text typed since.
	restoreDetached(revision: string) {
		const sent = submitted.get(revision);
		if (!sent) return false;
		submitted.delete(revision);
		const stored = this.detached && read(this.storageKey);
		if (
			stored &&
			stored.revision !== revision &&
			!submitted.has(stored.revision)
		) {
			this.detached = false;
			this.restore(stored);
		}
		const typed = this.detached ? "" : this.text;
		const files = this.detached ? [] : this.files.peek();
		const mentions = this.detached ? [] : this.mentions.peek();
		this.detached = false;
		this.restore({
			...sent,
			text: [sent.text, typed].filter((text) => text.trim()).join("\n\n"),
			mentions: [...new Set([...sent.mentions, ...mentions])],
		});
		this.kept = false;
		this.saveFiles([...this.files.peek(), ...files]);
		return true;
	}

	accept(revision: string) {
		submitted.delete(revision);
		try {
			if (read(this.storageKey)?.revision === revision)
				write(this.storageKey, null);
		} catch {}
	}

	watch(sync: () => void) {
		const off = [this.files, this.mentions, this.asText].map((signal) =>
			signal.subscribe(sync),
		);
		return () => {
			for (const unsubscribe of off) unsubscribe();
		};
	}

	add(f: DraftFile) {
		this.saveFiles([...this.files.value, f]);
	}

	update(key: string, patch: Partial<DraftFile>) {
		this.saveFiles(
			this.files.value.map((f) => (f.key === key ? { ...f, ...patch } : f)),
		);
	}

	remove(key: string) {
		const f = this.files.value.find((x) => x.key === key);
		f?.abort?.abort();
		if (f?.preview && !f.saved) URL.revokeObjectURL(f.preview);
		this.saveFiles(this.files.value.filter((x) => x.key !== key));
	}

	clear() {
		for (const f of this.files.value) {
			f.abort?.abort();
			if (f.preview && !f.saved) URL.revokeObjectURL(f.preview);
		}
		// A watcher that ran before the files are gone would end the detached state.
		batch(() => {
			this.mentions.value = [];
			this.asText.value = false;
			this.saveFiles([]);
		});
	}

	moveTo(key: string) {
		if (!this.text.trim() && !this.files.peek().length) return;
		if (uploadingDrafts.get(this.storageKey) === this)
			uploadingDrafts.delete(this.storageKey);
		try {
			write(this.storageKey, null);
		} catch {}
		this.storageKey = key;
		this.kept = false;
		this.saveFiles(this.files.peek());
	}

	blocked(): string | null {
		const fs = this.files.value;
		if (fs.some((f) => f.state === "preparing" || f.state === "uploading"))
			return "Wait for the files to finish uploading";
		if (fs.some((f) => f.state === "failed"))
			return fs.some((f) => f.state === "failed" && !f.file)
				? "Remove the interrupted attachment and choose it again"
				: "Remove or retry the file that failed";
		return null;
	}

	ready(): AttachmentSaved[] {
		return this.files.peek().flatMap((f) => (f.saved ? [f.saved] : []));
	}

	body(text: string): string {
		const lines = this.ready().map(attachedLine);
		const t = text.trim();
		if (!lines.length) return t;
		return t ? `${t}\n\n${lines.join("\n")}` : lines.join("\n");
	}
}

export const openComposers = new Map<
	string,
	{
		draft: ComposerDraft;
		field: () => HTMLTextAreaElement | null;
		text: () => string;
		accept: (revision: string) => void;
		persistent: boolean;
	}
>();

export function directDraftKey(ids: string[] | undefined, viaParent = false) {
	return JSON.stringify([ids, viaParent]);
}

/** Keeps the message when its recipients change. A draft at `to` wins. */
export function moveDraft(from: string, to: string) {
	if (read(to) || uploadingDrafts.has(to)) return;
	(openComposers.get(from)?.draft ?? ComposerDraft.open(from, null)).moveTo(to);
}

export function setInputValue(
	ta: HTMLTextAreaElement,
	text: string,
	start = 0,
	end = ta.value.length,
	opts?: { focus?: boolean; caret?: number },
) {
	if (opts?.focus) ta.focus();
	ta.setRangeText(
		text,
		start,
		end,
		opts?.caret === undefined ? "end" : "preserve",
	);
	if (opts?.caret !== undefined) ta.setSelectionRange(opts.caret, opts.caret);
	ta.dispatchEvent(new Event("input", { bubbles: true }));
}

export function addAgentDraftText(
	id: string,
	quote: string,
	viaParent = false,
): string | null {
	const key = directDraftKey([id], viaParent);
	const open = openComposers.get(key);
	const field = open?.field();
	const draft = open?.draft ?? ComposerDraft.open(key, `agent:${id}`);
	const prior = field?.value ?? draft.text;
	const value = prior ? `${prior}\n\n${quote}` : quote;
	if (draft.body(value).length > 64 * 1024)
		return "Select fewer lines to fit the message limit.";
	if (field) {
		setInputValue(field, value);
	} else {
		draft.text = value;
		if (!draft.checkpoint().saved)
			return "Could not save the review in the chat draft.";
	}
	return null;
}

export const KEPT_DRAFTS = "pulsar:kept-drafts";

export function keepDrafts(): boolean {
	try {
		const all = JSON.parse(sessionStorage.getItem(KEPT_DRAFTS) ?? "{}");
		for (const [key, c] of openComposers) {
			if (c.persistent) {
				if (!c.draft.checkpoint().saved) return false;
				continue;
			}
			const text = c.text();
			if (text.trim()) all[key] = text;
		}
		sessionStorage.setItem(KEPT_DRAFTS, JSON.stringify(all));
		return true;
	} catch {
		return false;
	}
}

declare global {
	interface Window {
		__pulsarKeepDrafts?: () => boolean;
	}
}
if (typeof window !== "undefined") window.__pulsarKeepDrafts = keepDrafts;

export function takeKeptDraft(key: string): string | null {
	try {
		const all = JSON.parse(sessionStorage.getItem(KEPT_DRAFTS) ?? "{}");
		const text = all[key];
		if (typeof text !== "string") return null;
		delete all[key];
		sessionStorage.setItem(KEPT_DRAFTS, JSON.stringify(all));
		return text;
	} catch {
		return null;
	}
}

export function showsStop(
	agent: AgentRow | null,
	hasText: boolean,
	draft: ComposerDraft,
): boolean {
	return (
		!!agent &&
		agent.state === "busy" &&
		agent.canStop &&
		can("stop") &&
		!hasText &&
		draft.files.value.length === 0
	);
}
