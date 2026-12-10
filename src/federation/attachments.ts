import { splitAttached } from "../attached-text.ts";
import type {
	AttachmentProgress,
	AttachmentSaved,
	FileContent,
	FileEntry,
	FileSearch,
	FileTree,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import { ATTACH_LIMITS } from "../service/attachments.ts";
import type { Principal } from "../service/caller.ts";
// The viewer's own caps, so a peer can't send more.
import { IMAGE_MAX, TEXT_MAX, TREE_MAX } from "../service/files.ts";
import { type RemoteAttachments, splitAddress } from "../service/pool.ts";
import { UPLOAD_IMAGE_ID } from "../upload-images.ts";
import type { Federation } from "./index.ts";
import { OLD_NODE } from "./protocol.ts";

/** Image types the viewer shows (what the home node sniffed). */
const VIEW_IMAGES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);
const CONTENT_KINDS = new Set([
	"text",
	"pdf",
	"image",
	"binary",
	"too_large",
	"sensitive",
]);

const str = (v: unknown, max: number) =>
	typeof v === "string" ? v.slice(0, max) : undefined;

/**
 * The file viewer of agents on other machines: reads forwarded to the
 * home node (it checks `transcript.read` for the user), replies checked
 * for shape and clamped to this node's own limits.
 */
export class RemoteFilesRelay {
	protected readonly fed: Federation;

	constructor(fed: Federation) {
		this.fed = fed;
	}

	async tree(address: string, path: string, as?: Principal): Promise<FileTree> {
		const r = await this.ask(address, { op: "files.tree", path }, as);
		if (!r)
			return {
				agent: address,
				path,
				available: false,
				reason: "unsupported",
				entries: [],
			};
		const t = (r.tree ?? {}) as Record<string, unknown>;
		const entries: FileEntry[] = Array.isArray(t.entries)
			? (t.entries as Record<string, unknown>[])
					.filter(
						(e) =>
							e &&
							typeof e.name === "string" &&
							typeof e.path === "string" &&
							(e.kind === "file" || e.kind === "dir"),
					)
					.slice(0, TREE_MAX)
					.map((e) => ({
						name: (e.name as string).slice(0, 1024),
						path: (e.path as string).slice(0, 4096),
						kind: e.kind as "file" | "dir",
					}))
			: [];
		return {
			agent: address,
			path: str(t.path, 4096) ?? path,
			available: t.available === true,
			...(t.reason ? { reason: String(t.reason).slice(0, 40) } : {}),
			entries,
			...(t.truncated === true ? { truncated: true } : {}),
		};
	}

	async read(
		address: string,
		path: string,
		as?: Principal,
		reveal = false,
	): Promise<FileContent> {
		const r = await this.ask(
			address,
			{ op: "files.read", path, ...(reveal ? { reveal } : {}) },
			as,
		);
		if (!r)
			return { agent: address, path, available: false, reason: "unsupported" };
		const c = (r.content ?? {}) as Record<string, unknown>;
		const kind = CONTENT_KINDS.has(String(c.kind))
			? (c.kind as FileContent["kind"])
			: undefined;
		return {
			agent: address,
			path: str(c.path, 4096) ?? path,
			available: c.available === true,
			...(c.reason ? { reason: String(c.reason).slice(0, 40) } : {}),
			...(kind ? { kind } : {}),
			...(typeof c.size === "number" ? { size: c.size } : {}),
			...(kind === "text" && typeof c.text === "string"
				? { text: c.text.slice(0, TEXT_MAX) }
				: {}),
			...(c.truncated === true ? { truncated: true } : {}),
			...((kind === "image" && VIEW_IMAGES.has(String(c.mediaType))) ||
			(kind === "pdf" && c.mediaType === "application/pdf")
				? { mediaType: String(c.mediaType) }
				: {}),
			repoPath: str(c.repoPath, 4096) ?? null,
		};
	}

	async image(
		address: string,
		path: string,
		as?: Principal,
	): Promise<{ mediaType: string; data: Buffer }> {
		const r = await this.ask(
			address,
			{ op: "files.read", path, raw: true },
			as,
		);
		if (!r)
			throw new RpcError("unsupported", "that machine runs an older pulsar");
		const data =
			typeof r.data === "string" ? Buffer.from(r.data, "base64") : null;
		if (
			!data ||
			(!VIEW_IMAGES.has(String(r.mediaType)) &&
				r.mediaType !== "application/pdf") ||
			data.length > IMAGE_MAX
		)
			throw new RpcError("unsupported_media", "the home node sent no image");
		return { mediaType: String(r.mediaType), data };
	}

	/** The home node's reply; null when it is too old for these ops. */
	private async ask(
		address: string,
		action:
			| { op: "files.tree"; path: string }
			| { op: "files.read"; path: string; raw?: boolean; reveal?: boolean },
		as?: Principal,
	): Promise<Record<string, unknown> | null> {
		try {
			return await this.fed.act(
				address,
				{ ...action, agent: localId(address) },
				as,
			);
		} catch (e) {
			if (e instanceof RpcError && OLD_NODE.has(e.code)) return null;
			throw e;
		}
	}
}

/**
 * Attachments and the `@` file list of agents on other machines: forwarded
 * actions (`act` frames, carrying the user) to the agent's home node.
 */
export class RemoteAttachmentsRelay
	extends RemoteFilesRelay
	implements RemoteAttachments
{
	async forwardLines(
		parent: string,
		child: string,
		refs: string[],
		as: Principal,
		session?: string,
	): Promise<string[]> {
		const r = await this.fed.act(
			parent,
			{
				op: "attachments.forward",
				agent: localId(parent),
				child,
				refs,
				...(session && { session }),
			},
			as,
		);
		if (
			!Array.isArray(r.lines) ||
			r.lines.length !== refs.length ||
			!r.lines.every(
				(line) =>
					typeof line === "string" &&
					line.length < 4096 &&
					!/[\r\n]/.test(line) &&
					splitAttached(line).files.length === 1,
			)
		)
			throw new RpcError(
				"unreachable",
				"Invalid forwarded attachments from the home machine",
			);
		return r.lines as string[];
	}

	async progress(
		address: string,
		file: { upload: string; index: number },
		as: Principal,
	): Promise<AttachmentProgress> {
		return progressOf(
			await this.fed.act(
				address,
				{ op: "attachments.progress", agent: localId(address), ...file },
				as,
			),
		);
	}

	async chunk(
		address: string,
		chunk: {
			upload: string;
			index: number;
			offset: number;
			data: Uint8Array;
			resume?: boolean;
		},
		as: Principal,
	): Promise<AttachmentProgress> {
		const r = await this.fed.act(
			address,
			{
				op: "attachments.chunk",
				agent: localId(address),
				upload: chunk.upload,
				index: chunk.index,
				offset: chunk.offset,
				data: Buffer.from(chunk.data).toString("base64"),
				...(chunk.resume && { resume: true }),
			},
			as,
		);
		const progress = progressOf(r);
		if (
			!progress.file &&
			progress.received !== chunk.offset + chunk.data.length
		)
			throw new RpcError(
				"unreachable",
				"Invalid attachment offset from the home machine",
			);
		return progress;
	}

	async files(address: string, q: string, as?: Principal): Promise<FileSearch> {
		try {
			const r = await this.fed.act(
				address,
				{ op: "files.search", agent: localId(address), q },
				as,
			);
			const f = r.files as FileSearch | undefined;
			return {
				agent: address,
				available: f?.available === true,
				...(f?.reason ? { reason: String(f.reason) } : {}),
				...(f?.truncated === true ? { truncated: true } : {}),
				items: Array.isArray(f?.items)
					? f.items
							.filter(
								(h) =>
									h &&
									typeof h.path === "string" &&
									(h.kind === "file" || h.kind === "dir"),
							)
							.slice(0, 50)
							.map((h) => ({ path: h.path.slice(0, 4096), kind: h.kind }))
					: [],
			};
		} catch (e) {
			if (e instanceof RpcError && OLD_NODE.has(e.code))
				return {
					agent: address,
					available: false,
					reason: "unsupported",
					items: [],
				};
			throw e;
		}
	}
}

function localId(address: string): string {
	const target = splitAddress(address);
	if (!target) throw new RpcError("not_found", `no agent ${address}`);
	return target.localId;
}

/** Checks the offset and saved-file metadata from the home node. */
function progressOf(reply: Record<string, unknown>): AttachmentProgress {
	const received = reply.received;
	const file = savedFile(reply.file);
	if (
		typeof received !== "number" ||
		!Number.isSafeInteger(received) ||
		received < 0 ||
		received > ATTACH_LIMITS.fileBytes ||
		(reply.file != null && !file) ||
		(file && file.size !== received)
	)
		throw new RpcError(
			"unreachable",
			"Invalid attachment progress from the home machine",
		);
	return { received, file };
}

/** A saved file as the home node reported it, checked for shape. */
function savedFile(v: unknown): AttachmentSaved | null {
	if (!v || typeof v !== "object") return null;
	const f = v as Record<string, unknown>;
	if (
		typeof f.path !== "string" ||
		typeof f.name !== "string" ||
		typeof f.type !== "string" ||
		typeof f.size !== "number"
	)
		return null;
	return {
		...(typeof f.imageRef === "string" && UPLOAD_IMAGE_ID.test(f.imageRef)
			? { imageRef: f.imageRef }
			: {}),
		...(typeof f.forwardRef === "string" && UPLOAD_IMAGE_ID.test(f.forwardRef)
			? { forwardRef: f.forwardRef }
			: {}),
		...(f.imageDelivery === "inline" || f.imageDelivery === "path"
			? { imageDelivery: f.imageDelivery }
			: {}),
		name: f.name.slice(0, 200),
		type: f.type.slice(0, 130),
		size: f.size,
		path: f.path.slice(0, 4096),
	};
}
