import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";

import { IMAGE_TYPES, type MediaType } from "../transcripts/types.ts";

export function acpInlineType(value: unknown): MediaType | undefined {
	if (typeof value !== "string" || value.length > 32) return undefined;
	const mime = value.toLowerCase();
	if (mime === "application/pdf") return mime;
	if (mime === "image/jpg") return "image/jpeg";
	return IMAGE_TYPES.find((type) => type === mime);
}

/** Only inline bytes are eligible. External URIs never supply file content. */
export function acpInlineMedia(
	block: ContentBlock,
): { encoded: string; mediaType: MediaType } | undefined {
	if (block.type === "image" && typeof block.data === "string") {
		const mediaType = acpInlineType(block.mimeType);
		if (mediaType && mediaType !== "application/pdf")
			return { encoded: block.data, mediaType };
	}
	if (
		block.type === "resource" &&
		"blob" in block.resource &&
		typeof block.resource.blob === "string"
	) {
		const mediaType = acpInlineType(block.resource.mimeType);
		if (mediaType) return { encoded: block.resource.blob, mediaType };
	}
	if (block.type !== "resource_link" || typeof block.uri !== "string")
		return undefined;
	const header = /^data:([^;,]{1,32});base64,/i.exec(block.uri);
	if (!header) return undefined;
	const mediaType = acpInlineType(header[1]);
	if (
		mediaType &&
		(block.mimeType == null || acpInlineType(block.mimeType) === mediaType)
	)
		return { encoded: block.uri.slice(header[0].length), mediaType };
}

/** The safe text for a recognized inline attachment. */
function mediaLabel(block: ContentBlock) {
	const media = acpInlineMedia(block);
	return media
		? media.mediaType === "application/pdf"
			? "[document]"
			: "[image]"
		: undefined;
}

/** Text shown for ACP content in messages, peer traffic and tool results. */
export function acpContentText(block: ContentBlock): string {
	switch (block.type) {
		case "text":
			return block.text;
		case "image":
		case "audio":
			return `[${block.type}]`;
		case "resource": {
			const label = mediaLabel(block);
			if (label) return label;
			if ("text" in block.resource) return block.resource.text;
			return /^data:/i.test(block.resource.uri)
				? "[resource]"
				: block.resource.uri;
		}
		case "resource_link": {
			const label = mediaLabel(block);
			if (label) return label;
			if (!/^data:/i.test(block.uri)) return block.uri;
			return block.name &&
				block.name.length <= 200 &&
				!/data:/i.test(block.name)
				? block.name
				: "[resource]";
		}
	}
}

/** Text chunks join verbatim. Each attachment occupies its own paragraph. */
export function acpMessageChunk(block: ContentBlock): string {
	const text = acpContentText(block);
	return block.type === "text" || !text ? text : `\n\n${text}\n\n`;
}

/** Slice end inside `text` at `offset + capacity` without splitting a surrogate pair. */
export function nextChunkEnd(text: string, offset: number, capacity: number) {
	const end = Math.min(text.length, offset + capacity);
	return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")
		? end - 1
		: end;
}

/** Keep the same visible content in replay without buffering encoded media. */
export function acpTranscriptUpdate(
	update: SessionUpdate,
	retainMedia?: (encoded: string) => boolean,
): SessionUpdate {
	const content = (block: ContentBlock, chunk = false): ContentBlock => {
		const payload = acpInlineMedia(block)?.encoded;
		if (payload !== undefined && retainMedia?.(payload)) return block;
		return {
			type: "text",
			text: chunk ? acpMessageChunk(block) : acpContentText(block),
		};
	};
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
		case "user_message_chunk":
		case "session_message_chunk":
			return {
				...update,
				content: content(update.content, true),
			};
		case "session_message":
			if (!update.content) return update;
			return {
				...update,
				content: update.content.map((block) => content(block)),
			};
		case "tool_call":
		case "tool_call_update":
			if (!update.content) return update;
			return {
				...update,
				content: update.content.map((item) =>
					item.type === "content"
						? {
								type: "content",
								content: content(item.content),
							}
						: item,
				),
			};
		default:
			return update;
	}
}
