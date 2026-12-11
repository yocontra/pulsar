import { rec as record } from "./shared.ts";
import type { RecordedEdit } from "./types.ts";

/** Result metadata crosses the transcript wire on the call and its result. Never copy snapshots. */
const MAX_FILES = 32;
const MAX_BYTES = 32_768;
const MAX_ROWS = 512;
const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const pathValue = (x: unknown) =>
	typeof x === "string" && x && x.length <= 4096 && !/\p{Cc}/u.test(x)
		? x
		: undefined;

function unified(lines: string[]) {
	let i = lines.findIndex((line) => header.test(line));
	if (i < 0) return;
	const start = i;
	while (i < lines.length) {
		const h = header.exec(lines[i++]!);
		if (!h) return;
		let old = h[2] === undefined ? 1 : Number(h[2]),
			next = h[4] === undefined ? 1 : Number(h[4]);
		while (i < lines.length && !header.test(lines[i]!)) {
			const row = lines[i++]!;
			if (row === "\\ No newline at end of file") continue;
			if (!/^[ +-]/.test(row)) return;
			if (row[0] !== "+") old--;
			if (row[0] !== "-") next--;
		}
		if (old !== 0 || next !== 0) return;
	}
	return `${lines.slice(start).join("\n")}\n`;
}

/** OMP numbers context and removals from the old file, and additions from the new one.
 * Only the first pipe separates metadata; all later pipes are source text. */
function numbered(lines: string[]) {
	let old = 1,
		next = 1,
		oldStart = 1,
		newStart = 1;
	let rows: string[] = [];
	const out: string[] = [];
	const flush = () => {
		if (!rows.length) return;
		const removed = old - oldStart,
			added = next - newStart;
		out.push(
			`@@ -${removed ? oldStart : oldStart - 1},${removed} +${added ? newStart : newStart - 1},${added} @@`,
			...rows,
		);
		rows = [];
	};
	for (const line of lines) {
		if (!line) {
			flush();
			continue;
		}
		const m = /^([ +-]) *(\d+)\|(.*)$/.exec(line);
		if (!m) return;
		const sign = m[1]!,
			at = Number(m[2]);
		if (!Number.isSafeInteger(at) || at < 1) return;
		const gap = at - (sign === "+" ? next : old);
		if (gap < 0) return;
		if (gap) {
			flush();
			old += gap;
			next += gap;
		}
		if (!rows.length) {
			oldStart = old;
			newStart = next;
		}
		rows.push(sign + m[3]);
		if (sign !== "+") old++;
		if (sign !== "-") next++;
	}
	flush();
	return out.length ? `${out.join("\n")}\n` : undefined;
}

export function recordedEdits(
	details: unknown,
	callPath?: string,
): RecordedEdit[] | undefined {
	const d = record(details);
	if (d.interrupted || d.cancelled || d.canceled || d.errorKind) return;
	const entries = Array.isArray(d.perFileResults) ? d.perFileResults : [d];
	const edits: RecordedEdit[] = [];
	let left = MAX_BYTES,
		rowsLeft = MAX_ROWS;
	for (const entry of entries.slice(0, MAX_FILES)) {
		const f = record(entry);
		if (
			f.isError ||
			f.errorText ||
			f.errorKind ||
			f.interrupted ||
			f.cancelled ||
			f.canceled
		)
			continue;
		const raw =
			typeof f.patch === "string"
				? f.patch
				: typeof f.diff === "string"
					? f.diff
					: undefined;
		if (raw === undefined) continue;
		// Native pi omits details.path. Its patch headers contain the exact path
		// even when a transcript page starts after the original tool call.
		const pair =
			/^--- ([^\t\r\n]+)(?:\t[^\n]*)?\r?\n\+\+\+ ([^\t\r\n]+)(?:\t[^\n]*)?\r?\n/.exec(
				raw.slice(0, 8300),
			);
		const patchPath =
			pair && pair[1] === pair[2] ? pathValue(pair[1]) : undefined;
		const path =
			pathValue(f.path) ??
			(entries.length === 1 ? (patchPath ?? pathValue(callPath)) : undefined);
		if (!path) continue;
		const oldPath = pathValue(f.sourcePath);
		const status =
			oldPath && oldPath !== path
				? "moved"
				: f.op === "create"
					? "added"
					: f.op === "delete"
						? "deleted"
						: "modified";
		let patch: string | undefined;
		if (raw.length <= left) {
			const lines = raw.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
			if (lines.length <= rowsLeft) {
				patch = lines.some((l) => header.test(l))
					? unified(lines)
					: numbered(lines);
				if (patch && Buffer.byteLength(patch) <= left) {
					left -= Buffer.byteLength(patch);
					rowsLeft -= lines.length;
				} else patch = undefined;
			}
		}
		edits.push({
			path,
			status,
			...(status === "moved" && { oldPath }),
			...(patch && { patch }),
		});
	}
	return edits.length ? edits : undefined;
}
