import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	patchFiles,
	patchText,
	permitsFileEdit,
	toolKind,
	toolPath,
} from "../transcripts/describe.ts";
import { pieces } from "../transcripts/edit-pieces.ts";
import { obj } from "../transcripts/summary.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import {
	newParseState,
	type TranscriptEvent,
	type TranscriptSource,
	toolSucceeded,
} from "../transcripts/types.ts";

const HISTORY_BYTES = 4 * 1024 * 1024;
const RECORD_BYTES = 256 * 1024;

function editedWorktree(
	event: TranscriptEvent,
	cwd: string,
	root: string,
	canonicalCwd: string,
	confirmed = false,
): boolean {
	if (event.sidechain) return false;
	const tool = event.tool;
	if (
		!tool ||
		!permitsFileEdit(tool.protocolKind) ||
		!(
			(event.kind === "tool_call" && (confirmed || tool.done)) ||
			(event.kind === "tool_result" && tool.detail?.edits?.length)
		) ||
		!toolSucceeded(tool)
	)
		return false;
	const kind = toolKind(tool.name);
	if (
		!tool.detail?.edits &&
		kind !== "edit" &&
		kind !== "write" &&
		kind !== "patch" &&
		kind !== "code" &&
		kind !== "notebook"
	)
		return false;
	if (obj(tool.input)?.command === "view") return false;
	const paths = tool.detail?.edits
		? tool.detail.edits.flatMap((e) => [e.path, e.oldPath ?? ""])
		: kind === "patch"
			? patchFiles(patchText(tool.input)).flatMap((file) => [
					file.path,
					file.moveTo ?? "",
				])
			: kind === "code"
				? pieces(tool.name, tool.input).flatMap((file) => [
						file.path,
						file.moveTo ?? "",
					])
				: [toolPath(tool.input)];
	return paths.some((path) => {
		if (!path || /^[a-z][\w+.-]*:\/\//i.test(path)) return false;
		const base = tool.cwd && tool.cwd !== cwd ? tool.cwd : canonicalCwd;
		const target = resolve(base, path);
		const normalized = target.startsWith(`${cwd}${sep}`)
			? resolve(canonicalCwd, relative(cwd, target))
			: target;
		const rel = relative(root, normalized);
		return (
			!!rel &&
			!isAbsolute(rel) &&
			!["..", ".git"].includes(rel.split(sep, 1)[0] ?? "")
		);
	});
}

async function polledHistory(
	source: Extract<TranscriptSource, { kind: "poll" }>,
	cwd: string,
	root: string,
) {
	const canonical = await realpath(cwd).catch(() => cwd);
	const outcomes = new Map<string, boolean>();
	const visited = new Set<string>();
	let cursor: string | null = null;
	for (let n = 0; n < 8; n++) {
		const page = await source.fetch(cursor);
		for (let i = page.events.length - 1; i >= 0; i--) {
			const event = page.events[i]!;
			const tool = event.tool;
			if (event.sidechain || !tool) continue;
			if (event.kind === "tool_result") {
				if (!outcomes.has(tool.callId))
					outcomes.set(tool.callId, toolSucceeded(tool));
			}
			const ok = outcomes.get(tool.callId);
			if (
				ok !== false &&
				editedWorktree(event, cwd, root, canonical, ok === true)
			)
				return true;
		}
		if (!page.cursor) return false;
		if (visited.has(page.cursor)) return null;
		visited.add(page.cursor);
		cursor = page.cursor;
	}
	return null;
}

export async function hasHistoricalEdits(
	transcript: ResolvedTranscript | null,
	cwd: string,
	root: string,
): Promise<boolean | null> {
	const source = transcript?.source;
	if (!transcript || !source) return false;
	if (source.kind === "poll") return polledHistory(source, cwd, root);
	if (source.guess) return false;
	const file = await open(source.path, "r");
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size === 0) return false;
		const size = Math.min(info.size, HISTORY_BYTES);
		const offset = info.size - size;
		let incomplete = offset > 0;
		const buffer = Buffer.allocUnsafe(size);
		const { bytesRead } = await file.read(buffer, 0, size, offset);
		const end = buffer.subarray(0, bytesRead).lastIndexOf(10);
		const start =
			offset || source.headerLine
				? buffer.subarray(0, bytesRead).indexOf(10) + 1
				: 0;
		if ((offset || source.headerLine) && !start)
			return incomplete ? null : false;
		const state = newParseState({ atStart: offset === 0, cwd });
		const canonicalCwd = await realpath(cwd).catch(() => cwd);
		for (const line of buffer
			.subarray(start, Math.max(start, end))
			.toString("utf8")
			.split("\n")) {
			if (!line) continue;
			if (
				line.length > RECORD_BYTES &&
				!(
					/"role"\s*:\s*"toolResult"/.test(line) &&
					/"toolName"\s*:\s*"edit"/.test(line)
				)
			) {
				incomplete = true;
				continue;
			}
			try {
				if (
					transcript
						.parse(line, state)
						.some((event) => editedWorktree(event, cwd, root, canonicalCwd))
				)
					return true;
			} catch {}
		}
		return incomplete ? null : false;
	} finally {
		await file.close();
	}
}
