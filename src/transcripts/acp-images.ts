import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import {
	DOCUMENT_MAX_BYTES,
	IMAGE_MAX_BYTES,
	IMAGE_TYPES,
	type MediaType,
} from "./types.ts";

export interface AcpMediaRef {
	digest: string;
	mediaType: MediaType;
	name?: string;
	bytes: number;
	scope?: string;
}

export function acpPdfName(value: unknown): string | undefined {
	if (
		typeof value !== "string" ||
		!value ||
		value.length > 200 ||
		value.startsWith(".") ||
		value !== value.trim() ||
		/[/\\<>:"|?*\p{C}]/u.test(value) ||
		!/\.pdf$/i.test(value)
	)
		return undefined;
	return value;
}

export function isAcpPdf(data: Buffer): boolean {
	return (
		/^%PDF-(?:1\.[0-7]|2\.0)[\t \r\n]/.test(
			data.subarray(0, 16).toString("latin1"),
		) && data.subarray(-1024).toString("latin1").trimEnd().endsWith("%%EOF")
	);
}

export function validAcpMediaRef(value: unknown): value is AcpMediaRef {
	if (!value || typeof value !== "object") return false;
	const ref = value as Partial<AcpMediaRef>;
	return (
		typeof ref.digest === "string" &&
		/^[a-f0-9]{64}$/.test(ref.digest) &&
		(ref.scope === undefined ||
			(typeof ref.scope === "string" && /^[a-f0-9]{32}$/.test(ref.scope))) &&
		(ref.mediaType === "application/pdf" ||
			IMAGE_TYPES.some((type) => type === ref.mediaType)) &&
		(ref.name === undefined ||
			(ref.mediaType === "application/pdf" &&
				acpPdfName(ref.name) !== undefined)) &&
		typeof ref.bytes === "number" &&
		Number.isSafeInteger(ref.bytes) &&
		ref.bytes > 0 &&
		ref.bytes <=
			(ref.mediaType === "application/pdf"
				? DOCUMENT_MAX_BYTES
				: IMAGE_MAX_BYTES)
	);
}

export function acpImageDirectory(transcript: string, scope?: string): string {
	return scope ? `${transcript}.${scope}.media` : `${transcript}.media`;
}

export async function readAcpMedia(
	transcript: string,
	value: unknown,
): Promise<Buffer | null> {
	if (!validAcpMediaRef(value)) return null;
	const directory = acpImageDirectory(transcript, value.scope);
	const filePath = join(directory, value.digest);
	try {
		if (!(await lstat(directory)).isDirectory()) return null;
		if (!(await lstat(filePath)).isFile()) return null;
		const file = await open(
			filePath,
			constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
		);
		try {
			const st = await file.stat();
			if (!st.isFile() || st.size !== value.bytes) return null;
			const data = Buffer.alloc(value.bytes);
			let offset = 0;
			while (offset < data.length) {
				const { bytesRead } = await file.read(
					data,
					offset,
					data.length - offset,
					offset,
				);
				if (!bytesRead) return null;
				offset += bytesRead;
			}
			return createHash("sha256").update(data).digest("hex") === value.digest
				? data
				: null;
		} finally {
			await file.close();
		}
	} catch {
		return null;
	}
}
