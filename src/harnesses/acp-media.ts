import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import {
	type AcpMediaRef,
	acpImageDirectory,
	acpPdfName,
	isAcpPdf,
} from "../transcripts/acp-images.ts";
import { sniffImage } from "../transcripts/image-type.ts";
import {
	DOCUMENT_MAX_BYTES,
	IMAGE_MAX_BYTES,
	type MediaType,
} from "../transcripts/types.ts";

import { acpInlineMedia } from "./acp-content.ts";

export type { AcpMediaRef } from "../transcripts/acp-images.ts";

const MAX_FILES = 256;
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;

export class AcpMediaWriter {
	private readonly directory: string;
	private bytes = 0;
	private readonly digests = new Set<string>();
	private initialized = false;
	private created = false;

	private readonly scope?: string;
	private readonly limit: number;
	constructor(transcript: string, stage?: "replay", limit = MAX_MEDIA_BYTES) {
		this.scope =
			stage === "replay" ? randomUUID().replaceAll("-", "") : undefined;
		this.limit = limit;
		this.directory = acpImageDirectory(transcript, this.scope);
	}

	private initialize() {
		try {
			mkdirSync(this.directory, { mode: 0o700 });
			this.created = true;
		} catch (error) {
			if (
				(error as NodeJS.ErrnoException).code !== "EEXIST" ||
				this.scope ||
				!lstatSync(this.directory).isDirectory()
			)
				throw error;
			for (const file of readdirSync(this.directory)) {
				if (this.digests.size >= MAX_FILES || this.bytes >= this.limit) break;
				if (!/^[a-f0-9]{64}$/.test(file)) continue;
				const st = lstatSync(join(this.directory, file));
				if (!st.isFile()) continue;
				this.digests.add(file);
				this.bytes += st.size;
			}
		}
		this.initialized = true;
	}

	save(block: ContentBlock): AcpMediaRef | null {
		const media = acpInlineMedia(block);
		if (!media?.encoded) return null;
		const { encoded, mediaType } = media;
		const pdf = mediaType === "application/pdf";
		const max = Math.min(
			this.limit,
			pdf ? DOCUMENT_MAX_BYTES : IMAGE_MAX_BYTES,
		);
		if (
			encoded.length > Math.ceil(max / 3) * 4 ||
			encoded.length % 4 === 1 ||
			(encoded.endsWith("=") && encoded.length % 4 !== 0)
		)
			return null;
		const head = Buffer.from(encoded.slice(0, 24), "base64");
		if (
			pdf
				? head.subarray(0, 5).toString("latin1") !== "%PDF-"
				: sniffImage(head) !== mediaType
		)
			return null;
		if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
		const ref = this.saveBytes(Buffer.from(encoded, "base64"), mediaType);
		if (!ref) return null;
		if (pdf && block.type === "resource_link") {
			const name = acpPdfName(block.name);
			if (name) ref.name = name;
		}
		if (
			pdf &&
			block.type === "resource" &&
			typeof block.resource.uri === "string" &&
			block.resource.uri.length <= 4096
		) {
			try {
				const url = new URL(block.resource.uri);
				if (!["data:", "javascript:", "blob:", "urn:"].includes(url.protocol)) {
					const name = acpPdfName(
						decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
					);
					if (name) ref.name = name;
				}
			} catch {}
		}
		return ref;
	}

	saveBytes(data: Buffer, mediaType: MediaType): AcpMediaRef | null {
		const pdf = mediaType === "application/pdf";
		if (
			!data.length ||
			data.length > (pdf ? DOCUMENT_MAX_BYTES : IMAGE_MAX_BYTES) ||
			(pdf ? !isAcpPdf(data) : sniffImage(data) !== mediaType)
		)
			return null;
		const digest = createHash("sha256").update(data).digest("hex");
		try {
			if (!this.initialized) this.initialize();
			if (!this.digests.has(digest)) {
				if (
					this.digests.size >= MAX_FILES ||
					this.bytes + data.length > this.limit
				)
					return null;
				const path = join(this.directory, digest);
				const fd = openSync(path, "wx", 0o600);
				try {
					writeFileSync(fd, data);
				} catch (error) {
					rmSync(path, { force: true });
					throw error;
				} finally {
					closeSync(fd);
				}
				this.digests.add(digest);
				this.bytes += data.length;
			}
			return {
				digest,
				mediaType,
				bytes: data.length,
				...(this.scope && { scope: this.scope }),
			};
		} catch {
			return null;
		}
	}

	discardStage() {
		if (this.scope && this.created)
			rmSync(this.directory, { recursive: true, force: true });
	}
}
