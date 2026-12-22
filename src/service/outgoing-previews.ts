import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { attachedUploadId, splitAttached } from "../attached-text.ts";
import { stateDir } from "../paths.ts";
import { parsePush } from "../push-frame.ts";
import { readVerifiedUpload } from "../read-upload-image.ts";
import type { Store } from "../store.ts";
import {
	type AcpMediaRef,
	acpImageDirectory,
	isAcpPdf,
	readAcpMedia,
} from "../transcripts/acp-images.ts";
import { sniffImage } from "../transcripts/image-type.ts";
import {
	IMAGE_TYPES,
	type MediaType,
	type TranscriptEvent,
} from "../transcripts/types.ts";
import type { Message } from "../types.ts";

const archive = (store: Store, agent: string) =>
	join(
		store.path === ":memory:" ? stateDir() : dirname(store.path),
		"outgoing",
		createHash("sha256").update(agent).digest("hex"),
	);

export interface OutgoingPreview extends AcpMediaRef {
	upload: string;
	name: string;
	pathDigest: string;
}

export class OutgoingPreviews {
	private readonly store: Store;
	constructor(store: Store) {
		this.store = store;
	}

	async remember(agent: string, login: string, message: Message) {
		const source = archive(this.store, agent);

		for (const file of splitAttached(message.body).files.slice(0, 10)) {
			const upload = attachedUploadId(file.path);
			if (!upload) continue;
			const scope =
				file.type === "application/pdf" ? `preview:${agent}` : agent;
			const grant = this.store.uploadedImages([upload], login, scope)?.[0];
			if (
				!grant ||
				grant.path !== file.path ||
				grant.mimeType !== file.type ||
				!(
					grant.mimeType === "application/pdf" ||
					IMAGE_TYPES.some((type) => type === grant.mimeType)
				)
			)
				continue;
			const bytes = await readVerifiedUpload(grant);
			const mediaType = grant.mimeType as MediaType;
			if (
				mediaType === "application/pdf"
					? !isAcpPdf(bytes)
					: sniffImage(bytes) !== mediaType
			)
				continue;
			if (!this.store.reserveOutgoingMedia(agent, grant.sha256, bytes.length))
				continue;
			const directory = acpImageDirectory(source);
			await mkdir(directory, { recursive: true, mode: 0o700 });
			if (!(await lstat(directory)).isDirectory()) continue;
			const path = join(directory, grant.sha256);
			if (!(await lstat(path).catch(() => null))) {
				const tmp = join(directory, randomUUID());
				try {
					await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
					await link(tmp, path).catch((err: NodeJS.ErrnoException) => {
						if (err.code !== "EEXIST") throw err;
					});
				} finally {
					await rm(tmp, { force: true });
				}
			}
			this.store.saveOutgoingPreview(agent, message.id, {
				digest: grant.sha256,
				mediaType,
				bytes: bytes.length,
				upload,
				pathDigest: createHash("sha256").update(file.path).digest("hex"),
				name: file.name,
			});
		}
	}

	async forget(agent: string) {
		const source = archive(this.store, agent);
		for (const target of [source, acpImageDirectory(source)])
			await rm(target, { recursive: true, force: true });
	}

	events(agent: string, events: TranscriptEvent[]): TranscriptEvent[] {
		return events.map((e) => {
			if (
				(e.role !== "user" && e.role !== "peer") ||
				!e.text.includes("Attached: ")
			)
				return e;
			const parsed = e.pulsar ? undefined : parsePush(e.text);
			const envelope = e.pulsar ?? parsed;
			if (!envelope?.messageId || envelope.sender === "agent") return e;
			const msg = envelope.messageId;
			const files = splitAttached(parsed?.body ?? e.text).files;
			if (!files.length) return e;
			const uploads = new Map(
				files.map((f) => [attachedUploadId(f.path), f.path]),
			);
			const images = [...(e.images ?? [])],
				documents = [...(e.documents ?? [])];
			for (const ref of this.store.outgoingPreviews(agent, msg)) {
				const path = uploads.get(ref.upload);
				if (
					!path ||
					createHash("sha256").update(path).digest("hex") !== ref.pathDigest
				)
					continue;
				const id = `outgoing:${msg}:${ref.upload}`;
				const url = `/api/v1/agents/${encodeURIComponent(agent)}/transcript/images/${encodeURIComponent(id)}`;
				const { mediaType, bytes } = ref;
				if (mediaType === "application/pdf") {
					if (!e.documents?.length)
						documents.push({ id, url, mediaType, bytes, name: ref.name });
				} else if (!e.images?.length)
					images.push({ id, url, mediaType, bytes });
			}
			return {
				...e,
				...(images.length && { images }),
				...(documents.length && { documents }),
			};
		});
	}

	async read(agent: string, id: string) {
		const m = /^outgoing:(m_[a-z0-9]+):([\w-]{24})$/.exec(id);
		if (!m) return null;
		const ref = this.store
			.outgoingPreviews(agent, m[1]!)
			.find((row) => row.upload === m[2]);
		const data =
			ref &&
			(await readAcpMedia(archive(this.store, agent), {
				digest: ref.digest,
				bytes: ref.bytes,
				mediaType: ref.mediaType,
			}));
		return data && ref ? { mediaType: ref.mediaType, data } : null;
	}
}
