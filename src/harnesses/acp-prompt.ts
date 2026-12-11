import type { ContentBlock } from "@agentclientprotocol/sdk";
import { readUploadedImage } from "../read-upload-image.ts";
import type { UploadedImage } from "../upload-images.ts";

export async function acpPrompt(
	text: string,
	images?: UploadedImage[],
): Promise<ContentBlock[]> {
	const content: ContentBlock[] = [{ type: "text", text }];
	for (const image of images ?? [])
		content.push(await readUploadedImage(image));
	return content;
}
