import { randomBytes } from "node:crypto";
import { neutralizeHumanTag, operatorName } from "../../../human-tag.ts";
import type { PluginStorageApi } from "../../../plugin-sdk.ts";
import { ArtifactError } from "./widgets.ts";

export const DOCS_STORAGE_KEY = "docs.json";

export interface DocComment {
	readonly id: string;
	readonly quote: string;
	readonly comment: string;
	readonly author: string;
	readonly createdAt: number;
	readonly forwarded: boolean;
}

export interface DocRecord {
	readonly id: string;
	title: string;
	markdown: string;
	sessionId: string | null;
	room: string | null;
	comments: DocComment[];
	version: number;
	readonly createdAt: number;
	updatedAt: number;
}

export interface DocSummary {
	readonly id: string;
	readonly title: string;
	readonly sessionId: string | null;
	readonly room: string | null;
	readonly commentCount: number;
	readonly version: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/**
 * Format an anchored doc comment for agent/room delivery, neutralizing any
 * spoofed `[human operator]` tags in title, author, quote, or comment body.
 */
export function formatAnchoredDocComment(
	doc: Pick<DocRecord, "id" | "title">,
	comment: Pick<DocComment, "quote" | "comment" | "author">,
): string {
	const safeTitle = neutralizeHumanTag(doc.title);
	const safeAuthor = neutralizeHumanTag(
		operatorName(comment.author, "reviewer"),
	);
	const safeQuote = neutralizeHumanTag(comment.quote)
		.split(/\r?\n/)
		.map((line) => `> ${line}`)
		.join("\n");
	const safeComment = neutralizeHumanTag(comment.comment);
	const body = `Comment on doc "${safeTitle}" (${doc.id}) by ${safeAuthor}:\n${safeQuote}\n\n${safeComment}`;
	return neutralizeHumanTag(body);
}

export class DocStore {
	private readonly storage: PluginStorageApi;
	private readonly docs = new Map<string, DocRecord>();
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
		const saved = await this.storage.readJson<{ docs?: DocRecord[] }>(
			DOCS_STORAGE_KEY,
			{ docs: [] },
		);
		if (Array.isArray(saved.docs)) {
			for (const d of saved.docs) {
				if (d && typeof d.id === "string" && typeof d.markdown === "string") {
					if (!Array.isArray(d.comments)) d.comments = [];
					this.docs.set(d.id, d);
				}
			}
		}
	}

	/** Saves one new or changed doc; a failed write leaves the old one. */
	private async save(next: DocRecord): Promise<void> {
		const before = this.docs.get(next.id);
		this.docs.set(next.id, next);
		try {
			await this.persist();
		} catch (err) {
			if (this.docs.get(next.id) === next) {
				if (before) this.docs.set(next.id, before);
				else this.docs.delete(next.id);
			}
			throw err;
		}
	}

	private async persist(): Promise<void> {
		await this.storage.writeJson(DOCS_STORAGE_KEY, {
			docs: [...this.docs.values()],
		});
	}

	private summarize(d: DocRecord): DocSummary {
		return {
			id: d.id,
			title: d.title,
			sessionId: d.sessionId,
			room: d.room,
			commentCount: d.comments.length,
			version: d.version,
			createdAt: d.createdAt,
			updatedAt: d.updatedAt,
		};
	}

	async create(input: {
		title: unknown;
		markdown: unknown;
		sessionId?: unknown;
		room?: unknown;
	}): Promise<DocRecord> {
		await this.ensureLoaded();
		if (typeof input.markdown !== "string") {
			throw new ArtifactError("markdown must be a string");
		}
		const title =
			typeof input.title === "string" && input.title.trim()
				? input.title.trim().slice(0, 140)
				: "Untitled Doc";
		const sessionId =
			typeof input.sessionId === "string" && input.sessionId.trim()
				? input.sessionId.trim()
				: null;
		const room =
			typeof input.room === "string" && input.room.trim()
				? input.room.trim()
				: null;
		const now = Date.now();
		const id = `d_${randomBytes(6).toString("hex")}`;
		const doc: DocRecord = {
			id,
			title,
			markdown: input.markdown,
			sessionId,
			room,
			comments: [],
			version: 1,
			createdAt: now,
			updatedAt: now,
		};
		await this.save(doc);
		return doc;
	}

	async read(docId: string): Promise<DocRecord | undefined> {
		await this.ensureLoaded();
		return this.docs.get(docId);
	}

	async list(filter?: {
		sessionId?: string;
		room?: string;
	}): Promise<DocSummary[]> {
		await this.ensureLoaded();
		const out: DocSummary[] = [];
		for (const d of this.docs.values()) {
			if (filter?.sessionId && d.sessionId !== filter.sessionId) continue;
			if (filter?.room && d.room !== filter.room) continue;
			out.push(this.summarize(d));
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async edit(
		docId: string,
		input: {
			title?: unknown;
			markdown?: unknown;
			old?: unknown;
			new?: unknown;
		},
	): Promise<DocRecord> {
		await this.ensureLoaded();
		const current = this.docs.get(docId);
		if (!current) {
			throw new ArtifactError(`doc "${docId}" not found`, "not_found", 404);
		}
		const doc = { ...current };
		let changed = false;
		if (typeof input.title === "string" && input.title.trim()) {
			doc.title = input.title.trim().slice(0, 140);
			changed = true;
		}
		if (typeof input.markdown === "string") {
			doc.markdown = input.markdown;
			changed = true;
		} else if (typeof input.old === "string" && typeof input.new === "string") {
			const idx = doc.markdown.indexOf(input.old);
			if (idx < 0) {
				throw new ArtifactError(
					"target text (`old`) not found in document",
					"edit_mismatch",
					409,
				);
			}
			doc.markdown =
				doc.markdown.slice(0, idx) +
				input.new +
				doc.markdown.slice(idx + input.old.length);
			changed = true;
		} else if (!changed) {
			throw new ArtifactError(
				"doc edit requires either `markdown` or both `old` and `new` strings",
			);
		}
		doc.version++;
		doc.updatedAt = Date.now();
		await this.save(doc);
		return doc;
	}

	async addComment(
		docId: string,
		input: {
			quote: unknown;
			comment: unknown;
			author?: unknown;
			sendToAgent?: unknown;
		},
		dispatch: {
			send(to: string, body: string): Promise<unknown>;
			postRoom(room: string, body: string): Promise<unknown>;
		},
	): Promise<{ doc: DocRecord; comment: DocComment; formatted: string }> {
		await this.ensureLoaded();
		const doc = this.docs.get(docId);
		if (!doc) {
			throw new ArtifactError(`doc "${docId}" not found`, "not_found", 404);
		}
		if (typeof input.quote !== "string" || !input.quote.trim()) {
			throw new ArtifactError("quote must be a non-empty string");
		}
		if (typeof input.comment !== "string" || !input.comment.trim()) {
			throw new ArtifactError("comment must be a non-empty string");
		}
		const author =
			typeof input.author === "string" && input.author.trim()
				? neutralizeHumanTag(operatorName(input.author.trim(), "reviewer"))
				: "reviewer";
		const shouldSend = input.sendToAgent !== false;

		const safeQuote = neutralizeHumanTag(input.quote.trim());
		const safeComment = neutralizeHumanTag(input.comment.trim());
		const formatted = formatAnchoredDocComment(doc, {
			quote: safeQuote,
			comment: safeComment,
			author,
		});

		let forwarded = false;
		if (shouldSend) {
			if (doc.sessionId) {
				await dispatch.send(doc.sessionId, formatted);
				forwarded = true;
			} else if (doc.room) {
				await dispatch.postRoom(doc.room, formatted);
				forwarded = true;
			}
		}

		const comment: DocComment = {
			id: `c_${randomBytes(5).toString("hex")}`,
			quote: safeQuote,
			comment: safeComment,
			author,
			createdAt: Date.now(),
			forwarded,
		};
		doc.comments.push(comment);
		doc.updatedAt = comment.createdAt;
		await this.persist();
		return { doc, comment, formatted };
	}
}
