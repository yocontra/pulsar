import { attachedLine, splitAttached } from "./attached-text.ts";
export function usesInlineImagePrompt(
	meta: Record<string, string>,
	extension: boolean,
) {
	return (extension || meta.acpChildPrompt === "1") && meta.acpImage === "1";
}

export const UPLOAD_IMAGE_ID = /^[A-Za-z0-9_-]{24}$/;
export const MAX_UPLOAD_IMAGES = 10;
export function validImageRefs(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.length <= MAX_UPLOAD_IMAGES &&
		value.every((id) => typeof id === "string" && UPLOAD_IMAGE_ID.test(id)) &&
		new Set(value).size === value.length
	);
}

export interface UploadedImage {
	path: string;
	expiresAt: number;
	mimeType: string;
	size: number;
	sha256: string;
}

export function withUploadedImagePaths(
	body: string,
	images: UploadedImage[],
): string {
	const existing = new Set(splitAttached(body).files.map((file) => file.path));
	const missing = images
		.filter((image) => !existing.has(image.path))
		.map((image) =>
			attachedLine({
				path: image.path,
				type: image.mimeType,
				size: image.size,
			}),
		);
	return missing.length
		? [body.trimEnd(), missing.join("\n")]
				.filter(Boolean)
				.join(existing.size ? "\n" : "\n\n")
		: body;
}

export function retainedImageRefs(
	refs: string[],
	oldBody: string,
	newBody: string,
): string[] {
	const oldPaths = new Set(
		splitAttached(oldBody).files.map((file) => file.path),
	);
	const retained = new Set<string>();
	for (const file of splitAttached(newBody).files) {
		if (!oldPaths.has(file.path)) continue;
		const id = /^(?:.*[/\\])?up_([\w-]{24})-/.exec(file.path)?.[1];
		if (id) retained.add(id);
	}
	return refs.filter((id) => retained.has(id));
}
