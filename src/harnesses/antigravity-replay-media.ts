import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { parsePush } from "../push-frame.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import type { AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import { antigravityImagesByEnvelope } from "./antigravity.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
} from "./antigravity-ident.ts";
import {
	confirmedToolMedia,
	recoverAntigravityToolMedia,
} from "./antigravity-tool-media.ts";

const MAX_IDS = 256;
const IMAGE_PARAGRAPH = "\n\n[image]";
const normalized = (text: string) => text.replace(/\r\n/g, "\n").trimEnd();

interface Candidate {
	line: number;
	text: string;
}

function replayCandidates(lines: string[]) {
	const frames = new Map<string, Candidate | null>();
	const tools = new Map<string, { line: number; event: TranscriptEvent }>();
	const seenToolIds = new Set<string>();
	let run: string[] = [];
	let hasMedia = false;
	const endUserTurn = () => {
		if (hasMedia) for (const id of run) frames.set(id, null);
		run = [];
		hasMedia = false;
	};
	for (const [line, raw] of lines.entries()) {
		if (!raw) continue;
		const event = JSON.parse(raw);
		if (
			event.kind === "tool_result" &&
			ANTIGRAVITY_SESSION_ID.test(event.tool?.callId ?? "") &&
			seenToolIds.size <= 4096 &&
			tools.size <= MAX_IDS
		) {
			const id = event.tool.callId;
			if (seenToolIds.has(id)) tools.delete(id);
			else if (confirmedToolMedia(event)) tools.set(id, { line, event });
			seenToolIds.add(id);
		}
		if (event.role !== "user" || event.kind !== "text") {
			endUserTurn();
			continue;
		}
		const text = normalized(event.text);
		if (event.acpImages?.length || /^\[image\]$/m.test(text)) hasMedia = true;
		let frame = text;
		while (frame.endsWith(IMAGE_PARAGRAPH))
			frame = frame.slice(0, -IMAGE_PARAGRAPH.length).trimEnd();
		const id = parsePush(frame)?.messageId;
		if (!id || !/^m_[a-z0-9]{8,64}$/.test(id)) continue;
		if (frames.size > MAX_IDS) continue;
		frames.set(id, frames.has(id) ? null : { line, text });
		run.push(id);
	}
	endUserTurn();
	if (tools.size > MAX_IDS || seenToolIds.size > 4096) tools.clear();
	return {
		frames: new Map(
			frames.size > MAX_IDS
				? []
				: [...frames].flatMap(([id, value]) =>
						value ? [[id, value] as const] : [],
					),
		),
		tools,
	};
}

export async function restoreAntigravityReplayMedia(
	session: string,
	stage: string,
	bytes: number,
	limit: number,
	media: AcpMediaWriter,
	home?: string,
	lookup = antigravityImagesByEnvelope,
	toolLookup?: Parameters<typeof recoverAntigravityToolMedia>[4],
) {
	if (!ANTIGRAVITY_SESSION_ID.test(session) || !bytes || bytes > limit) return;
	const original = await open(
		stage,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	const buffer = Buffer.alloc(bytes);
	try {
		const st = await original.stat();
		if (!st.isFile() || st.size !== bytes) return;
		let offset = 0;
		while (offset < bytes) {
			const { bytesRead } = await original.read(
				buffer,
				offset,
				bytes - offset,
				offset,
			);
			if (!bytesRead) return;
			offset += bytesRead;
		}
	} finally {
		await original.close();
	}
	const lines = buffer.toString("utf8").split("\n");
	const { frames, tools } = replayCandidates(lines);
	let changed = false;
	const attach = (line: number, refs: AcpMediaRef[]) => {
		if (!refs.length) return;
		const original = lines[line]!;
		const row = JSON.stringify({ ...JSON.parse(original), acpImages: refs });
		const added = Buffer.byteLength(row) - Buffer.byteLength(original);
		if (added + bytes > limit) return;
		bytes += added;
		lines[line] = row;
		changed = true;
	};
	if (frames.size) {
		const matches = await lookup(
			session,
			new Set(frames.keys()),
			antigravityConversations(home),
		);
		for (const [id, candidate] of frames) {
			const match = matches.get(id);
			if (!match || normalized(match.text) !== candidate.text) continue;
			attach(
				candidate.line,
				match.images.flatMap(
					({ data, mediaType }) => media.saveBytes(data, mediaType) ?? [],
				),
			);
		}
	}
	if (tools.size) {
		const rows = new Map(
			[...tools].map(([id, candidate]) => [id, candidate.event]),
		);
		const matches = await recoverAntigravityToolMedia(
			session,
			rows,
			media,
			home,
			toolLookup,
		);
		for (const [id, refs] of matches) attach(tools.get(id)!.line, refs);
	}
	if (changed) {
		const enriched = `${stage}.images.tmp`;
		const output = await open(enriched, "wx", 0o600);
		try {
			try {
				await output.writeFile(lines.join("\n"));
			} finally {
				await output.close();
			}
			await rename(enriched, stage);
		} finally {
			await rm(enriched, { force: true });
		}
	}
}
