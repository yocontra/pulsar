import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";
import { isAcpPdf } from "../transcripts/acp-images.ts";
import { sniffImage } from "../transcripts/image-type.ts";
import { DOCUMENT_MAX_BYTES, IMAGE_MAX_BYTES } from "../transcripts/types.ts";
import { acpInlineType } from "./acp-content.ts";

const MAX_ENCODED = Math.ceil(DOCUMENT_MAX_BYTES / 3) * 4;

const BLOB_RESOURCE =
	/^type='resource' resource=BlobResourceContents\(uri=AnyUrl\('([^'\\\r\n]{1,4096})'\), mimeType='([a-z]+\/[a-z0-9.-]+)', meta=None, blob='([A-Za-z0-9+/]+={0,2})'\) annotations=None meta=None(?![\s\S])/;
const DATA_LINK =
	/^name=(?:'([^'\\\r\n]{1,255})'|"([^"\\\r\n]{1,255})") title=None uri=AnyUrl\('data:([a-z]+\/[a-z0-9.-]+);base64,([A-Za-z0-9+/]+={0,2})'\) description=None mimeType='([a-z]+\/[a-z0-9.-]+)' size=None icons=None annotations=None meta=None type='resource_link'(?![\s\S])/;

function mediaBlock(text: string): ContentBlock | null {
	if (text.length > MAX_ENCODED + 4500) return null;
	const resource = BLOB_RESOURCE.exec(text);
	const link = resource ? null : DATA_LINK.exec(text);
	const mediaType = acpInlineType(resource?.[2] ?? link?.[3]);
	const blob = resource?.[3] ?? link?.[4];
	if (
		!mediaType ||
		(link && acpInlineType(link[5]) !== mediaType) ||
		!blob ||
		blob.length % 4 !== 0 ||
		blob.length > MAX_ENCODED
	)
		return null;
	const pdf = mediaType === "application/pdf";
	const padding = blob.endsWith("==") ? 2 : blob.endsWith("=") ? 1 : 0;
	if (
		(blob.length / 4) * 3 - padding >
		(pdf ? DOCUMENT_MAX_BYTES : IMAGE_MAX_BYTES)
	)
		return null;
	const head = Buffer.from(blob.slice(0, 24), "base64");
	if (
		pdf
			? !isAcpPdf(
					Buffer.concat([head, Buffer.from(blob.slice(-1368), "base64")]),
				)
			: sniffImage(head) !== mediaType
	)
		return null;
	return {
		type: "resource",
		resource: {
			mimeType: mediaType,
			uri:
				resource?.[1] ??
				`file:///${encodeURIComponent(Buffer.from(link?.[1] ?? link?.[2] ?? "document.pdf").toString("utf8"))}`,
			blob,
		},
	};
}

export function normalizeAcpToolMedia(update: SessionUpdate): SessionUpdate {
	if (
		(update.sessionUpdate !== "tool_call" &&
			update.sessionUpdate !== "tool_call_update") ||
		!update.content
	)
		return update;
	let changed = false;
	const content = update.content.map((item) => {
		if (
			item.type !== "content" ||
			item.content?.type !== "text" ||
			typeof item.content.text !== "string"
		)
			return item;
		const block = mediaBlock(item.content.text);
		if (!block) return item;
		changed = true;
		return { ...item, content: block };
	});
	return changed ? { ...update, content } : update;
}
