import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "../paths.ts";
import { validAcpMediaRef } from "../transcripts/acp-images.ts";
import {
	attachDocuments,
	attachImages,
	type FoundDocument,
	type FoundImage,
} from "../transcripts/summary.ts";
import type {
	TranscriptEvent,
	TranscriptSupport,
} from "../transcripts/types.ts";
import type { SessionRef } from "./types.ts";

export function acpTranscriptPath(harness: string, sessionId: string): string {
	const key = createHash("sha256")
		.update(JSON.stringify([harness, sessionId]))
		.digest("hex");
	return join(stateDir(), "acp", `${key}.jsonl`);
}

export const acpUsagePath = (path: string) =>
	path.replace(/\.jsonl$/, ".usage.json");
export const acpChildrenIndexPath = (path: string) => `${path}.children.json`;

function foundMedia(refs: unknown) {
	const documents: FoundDocument[] = [];
	const images: FoundImage[] = [];
	if (!Array.isArray(refs)) return { images, documents };
	for (const [index, ref] of refs.slice(0, 32).entries()) {
		if (validAcpMediaRef(ref)) {
			const part: FoundImage = {
				digest: ref.digest,
				bytes: ref.bytes,
				source: {
					mediaType: ref.mediaType,
					encoding: "acp-media",
					at: ["acpImages", index],
				},
			};
			if (ref.mediaType === "application/pdf")
				documents.push({ ...part, name: ref.name });
			else images.push(part);
		}
	}
	return { images, documents };
}

export const acpTranscript: TranscriptSupport<SessionRef> = {
	needsSession: true,
	async locate({ harness, sessionId }) {
		if (!sessionId) return null;
		const path = acpTranscriptPath(harness, sessionId);
		const info = await stat(path).catch(() => null);
		return info?.isFile() ? { kind: "file", path } : null;
	},
	parse(chunk, state) {
		const events: TranscriptEvent[] = [];
		for (const line of chunk.split("\n")) {
			try {
				const { acpImages, ...event } = JSON.parse(line) as TranscriptEvent & {
					acpImages?: unknown;
				};
				if (
					event &&
					typeof event.id === "string" &&
					typeof event.text === "string"
				) {
					delete event.images;
					delete event.documents;
					const { images, documents } = foundMedia(acpImages);
					attachImages(state, event, images);
					attachDocuments(state, event, documents);
					events.push(event);
				}
			} catch {}
		}
		return events;
	},
};
