import {
	IMAGE_TYPES,
	type MediaType,
	type TranscriptEvent,
} from "../transcripts/types.ts";
import type { AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "./antigravity-ident.ts";

type ToolRow = Pick<TranscriptEvent, "kind" | "role" | "text" | "tool"> & {
	acpImages?: AcpMediaRef[];
};
const nativeTimes =
	/^Created At: [\dT:.Z+-]{20,40}\nCompleted At: [\dT:.Z+-]{20,40}\n/;
const prefix = "Showing binary file of type ";

export function confirmedToolMedia(
	row: ToolRow,
): MediaType | "unspecified" | undefined {
	if (
		row.kind !== "tool_result" ||
		row.role !== "tool" ||
		row.tool?.name !== "read_file" ||
		row.tool.isError !== false ||
		row.tool.truncated ||
		row.acpImages?.length ||
		!ANTIGRAVITY_SESSION_ID.test(row.tool.callId ?? "")
	)
		return;
	if (row.text === "") return "unspecified";
	if (!row.text.startsWith(prefix)) return;
	const mime = row.text.slice(prefix.length);
	if (mime === "application/pdf") return mime;
	return IMAGE_TYPES.find((type) => type === mime);
}

type Lookup = typeof import("./antigravity.ts").antigravityToolMediaByCall;

export async function recoverAntigravityToolMedia(
	session: string,
	rows: ReadonlyMap<string, ToolRow>,
	writer: AcpMediaWriter,
	home?: string,
	lookup?: Lookup,
) {
	const refs = new Map<string, AcpMediaRef[]>();
	if (!rows.size || rows.size > 256 || !ANTIGRAVITY_SESSION_ID.test(session))
		return refs;
	const candidates = new Map<string, MediaType | "unspecified">();
	for (const [id, row] of rows) {
		const mime = confirmedToolMedia(row);
		if (mime && row.tool?.callId === id) candidates.set(id, mime);
	}
	if (!candidates.size) return refs;
	const read =
		lookup ?? (await import("./antigravity.ts")).antigravityToolMediaByCall;
	const matches = await read(
		session,
		new Set(candidates.keys()),
		antigravityConversations(home),
	);
	for (const [id, declared] of candidates) {
		const match = matches.get(id);
		const item = match?.media[0];
		if (
			!item ||
			match?.name !== "read_file" ||
			match.output.replace(nativeTimes, "") !== prefix + item.mediaType ||
			match.media.length !== 1 ||
			(declared !== "unspecified" && declared !== item.mediaType)
		)
			continue;
		const ref = writer.saveBytes(item.data, item.mediaType);
		if (ref) {
			if (item.name) ref.name = item.name;
			refs.set(id, [ref]);
		}
	}
	return refs;
}
