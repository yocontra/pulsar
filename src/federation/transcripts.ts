import { sessionNotice } from "../harnesses/acp-session-info.ts";
import type { ServerEvents } from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { Principal } from "../service/caller.ts";
import type { RemoteTranscripts } from "../service/pool.ts";
import {
	TRANSCRIPT_MISSING,
	type TranscriptMissing,
	type TranscriptPageResult,
} from "../service/transcripts.ts";
import { gapEvent, type TranscriptListener } from "../transcripts/tailer.ts";
import {
	IMAGE_TYPES,
	type MediaType,
	type TranscriptEvent,
} from "../transcripts/types.ts";
import type { Federation } from "./index.ts";
import { parseAddress, RemoteSseWatch } from "./shared.ts";

const IMAGE_SET = new Set<string>(IMAGE_TYPES);

/** Image and document URLs point at this node's API with the agent's pool address. */
function rewrite(
	address: string,
	events: TranscriptEvent[],
): TranscriptEvent[] {
	const url = (id: string) =>
		`/api/v1/agents/${encodeURIComponent(address)}/transcript/images/${encodeURIComponent(id)}`;
	return events.map((e) =>
		e.images?.length || e.documents?.length
			? {
					...e,
					...(e.images
						? { images: e.images.map((img) => ({ ...img, url: url(img.id) })) }
						: {}),
					...(e.documents
						? { documents: e.documents.map((d) => ({ ...d, url: url(d.id) })) }
						: {}),
				}
			: e,
	);
}

export class RemoteTranscriptReader implements RemoteTranscripts {
	private readonly fed: Federation;
	private readonly watches = new RemoteSseWatch<TranscriptEvent[]>();
	private readonly onNotice?: (notice: ServerEvents["sessionNotice"]) => void;

	constructor(
		fed: Federation,
		onNotice?: (notice: ServerEvents["sessionNotice"]) => void,
	) {
		this.onNotice = onNotice;
		this.fed = fed;
	}

	async page(
		address: string,
		cursor: string | null,
		as?: Principal,
	): Promise<TranscriptPageResult> {
		const { localId } = parseAddress(address);
		const r = await this.fed.act(
			address,
			{ op: "transcript.page", agent: localId, cursor },
			as,
		);
		const page = r.page as TranscriptPageResult | undefined;
		if (!page || !Array.isArray(page.events))
			throw new RpcError("unreachable", "the home node sent no page");
		return {
			events: rewrite(address, page.events),
			cursor: typeof page.cursor === "string" ? page.cursor : null,
			available: page.available !== false,
			...(page.available === false && {
				missing: TRANSCRIPT_MISSING.includes(page.missing as TranscriptMissing)
					? page.missing
					: "not_found",
			}),
		};
	}

	async image(address: string, imageId: string, as?: Principal) {
		const { localId } = parseAddress(address);
		const r = await this.fed.act(
			address,
			{ op: "transcript.image", agent: localId, imageId },
			as,
		);
		const mediaType = r.mediaType as MediaType;
		if (
			!(IMAGE_SET.has(mediaType) || mediaType === "application/pdf") ||
			typeof r.data !== "string"
		)
			throw new RpcError("unsupported_media", "the home node sent no image");
		return { mediaType, data: Buffer.from(r.data, "base64") };
	}

	subscribe(address: string, fn: TranscriptListener): () => void {
		parseAddress(address);
		return this.watches.watch(
			address,
			() => ({
				fed: this.fed,
				path: "/fed/v1/transcript",
				query: { agentAddress: address },
				retryMs: 1000,
				onOpen: (missed, emit) => {
					if (missed) emit([gapEvent()]);
				},
				onEvent: (event, data, emit, entry) => {
					if (event === "sessionNotice") {
						if (entry.ac.signal.aborted || !entry.fns.size) return;
						try {
							// Bind to the watch's authenticated peer and target; the payload supplies only display text.
							const notice = sessionNotice(address, JSON.parse(data));
							if (notice) this.onNotice?.(notice);
						} catch {}
						return;
					}
					if (event !== "transcript") return;
					try {
						const { events } = JSON.parse(data) as {
							events: TranscriptEvent[];
						};
						if (Array.isArray(events)) emit(rewrite(address, events));
					} catch {}
				},
			}),
			fn,
		);
	}

	close() {
		this.watches.close();
	}
}
