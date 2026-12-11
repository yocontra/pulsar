import type { ImageType } from "./types.ts";

export function sniffImage(data: Uint8Array): ImageType | null {
	const at = (i: number, ...bytes: number[]) =>
		bytes.every((b, j) => data[i + j] === b);
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (at(0, 0x47, 0x49, 0x46, 0x38) && (data[4] === 0x37 || data[4] === 0x39))
		return "image/gif";
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50))
		return "image/webp";
	return null;
}
