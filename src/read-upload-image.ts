import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { UploadedImage } from "./upload-images.ts";

export interface UploadedImageContent {
	type: "image";
	mimeType: string;
	data: string;
}

export async function readUploadedImage(
	image: UploadedImage,
): Promise<UploadedImageContent> {
	const bytes = await readVerifiedUpload(image);
	return {
		type: "image",
		mimeType: image.mimeType,
		data: bytes.toString("base64"),
	};
}

export async function readVerifiedUpload(
	image: UploadedImage,
): Promise<Buffer> {
	if (image.expiresAt <= Date.now())
		throw new Error("An uploaded file expired. Attach it again.");
	const file = await open(
		image.path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	).catch(() => {
		throw new Error("An uploaded image is unavailable. Attach it again.");
	});
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size !== image.size)
			throw new Error("An uploaded image changed. Attach it again.");
		const bytes = Buffer.alloc(image.size);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await file.read(
				bytes,
				offset,
				bytes.length - offset,
				offset,
			);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (
			offset !== bytes.length ||
			createHash("sha256").update(bytes).digest("hex") !== image.sha256
		)
			throw new Error("An uploaded image changed. Attach it again.");
		return bytes;
	} finally {
		await file.close();
	}
}
