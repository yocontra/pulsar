import { diffLines } from "diff";
import {
	patchFiles,
	patchText,
	permitsFileEdit,
	toolKind,
	toolPath,
} from "./describe.ts";
import { rec, asStr as str } from "./shared.ts";
import {
	type RecordedEdit,
	type TranscriptEvent,
	toolSucceeded,
} from "./types.ts";

/** `written`: a whole-file write with no word on whether the file was new. */
export type TurnFileStatus =
	| "added"
	| "modified"
	| "written"
	| "deleted"
	| "moved";

/** One file's part of one call. */
export interface Piece {
	path: string;
	status: TurnFileStatus;
	moveTo?: string;
	/** Header over this piece's rows ("Edit 2 of 3", a patch's `@@` line). */
	hunks: { label: string; rows: Row[] }[];
}
type Row = { sign: "+" | "-" | " "; text: string };

const first = (o: Record<string, unknown>, ...keys: string[]) => {
	for (const k of keys) {
		const v = str(o[k]);
		if (v) return v;
	}
	return "";
};

function lineRows(text: string, sign: "+" | "-"): Row[] {
	if (!text) return [];
	return text
		.replace(/\n$/, "")
		.split("\n")
		.map((t) => ({ sign, text: t }));
}

function diffRows(before: string, after: string): Row[] {
	const nl = (t: string) => (t && !t.endsWith("\n") ? `${t}\n` : t);
	const rows: Row[] = [];
	const parts = diffLines(nl(before), nl(after), { maxEditLength: 512 });
	if (!parts) return [...lineRows(before, "-"), ...lineRows(after, "+")];
	for (const part of parts) {
		const sign = part.added ? "+" : part.removed ? "-" : " ";
		for (const text of part.value.replace(/\n$/, "").split("\n"))
			rows.push({ sign, text });
	}
	return rows;
}

const OLD = ["old_string", "oldText", "old_str", "oldString"];
const NEW = ["new_string", "newText", "new_str", "newString"];

/** A non-file target: omp's `proc://` job input and `xd://` devices. */
const notAFile = (path: string) => /^(proc|xd):\/\//i.test(path);

/** What one call changed, file by file (before checking it applied). */
export function pieces(
	name: string,
	input: unknown,
	result?: string,
	recorded?: RecordedEdit[],
): Piece[] {
	if (recorded)
		return recorded.map((file) => {
			const hunks: Piece["hunks"] = [];
			for (const line of file.patch?.split("\n") ?? []) {
				if (line.startsWith("@@")) hunks.push({ label: line, rows: [] });
				else {
					const sign = line[0];
					if (sign === " " || sign === "+" || sign === "-")
						hunks.at(-1)?.rows.push({ sign, text: line.slice(1) });
				}
			}
			return {
				path: file.oldPath ?? file.path,
				status: file.status,
				...(file.oldPath && { moveTo: file.path }),
				hunks,
			};
		});
	const a = rec(input);
	const kind = toolKind(name);
	const path = toolPath(input);
	if (kind === "patch") {
		return patchFiles(patchText(input)).map((f) => {
			const hunks: Piece["hunks"] = [];
			for (const line of f.lines) {
				if (line.startsWith("@@")) {
					// A bare `@@` says nothing: label only `@@ fn` context lines.
					hunks.push({ label: line.trim() === "@@" ? "" : line, rows: [] });
					continue;
				}
				const sign = line[0];
				if (sign !== "+" && sign !== "-" && sign !== " ") continue;
				if (!hunks.length) hunks.push({ label: "", rows: [] });
				hunks[hunks.length - 1]!.rows.push({ sign, text: line.slice(1) });
			}
			const status: TurnFileStatus = f.moveTo
				? "moved"
				: f.op === "add"
					? "added"
					: f.op === "delete"
						? "deleted"
						: "modified";
			return {
				path: f.path,
				status,
				...(f.moveTo ? { moveTo: f.moveTo } : {}),
				hunks: hunks.filter((h) => h.rows.length),
			};
		});
	}
	if (!path || notAFile(path)) return [];
	if (kind === "edit") {
		const cmd = str(a.command);
		// str_replace_editor: one tool, several commands.
		if (cmd === "view" || cmd === "undo_edit") return [];
		if (cmd === "create")
			return [
				{
					path,
					status: "added",
					hunks: [{ label: "", rows: lineRows(str(a.file_text), "+") }],
				},
			];
		if (cmd === "insert")
			return [
				{
					path,
					status: "modified",
					hunks: [{ label: "", rows: lineRows(str(a.new_str), "+") }],
				},
			];
		const edits = Array.isArray(a.edits) && a.edits.length ? a.edits : [a];
		return [
			{
				path,
				status: "modified",
				hunks: edits.map((e, i) => {
					const o = rec(e);
					return {
						label: edits.length > 1 ? `Edit ${i + 1} of ${edits.length}` : "",
						rows: diffRows(first(o, ...OLD), first(o, ...NEW)),
					};
				}),
			},
		];
	}
	if (kind === "write") {
		// Claude says which: "File created successfully" / "has been updated".
		const r = result ?? "";
		const status: TurnFileStatus = /updated|overwr/i.test(r)
			? "modified"
			: /creat|new file/i.test(r)
				? "added"
				: "written";
		return [
			{
				path,
				status,
				hunks: [
					{
						label: "",
						rows: lineRows(first(a, "content", "contents", "file_text"), "+"),
					},
				],
			},
		];
	}
	if (kind === "notebook") {
		const mode = str(a.edit_mode);
		const cell = str(a.cell_id);
		return [
			{
				path,
				status: "modified",
				hunks: [
					{
						label: `${mode === "insert" ? "New cell" : mode === "delete" ? "Deleted cell" : "Cell"}${cell ? ` ${cell}` : ""}`,
						rows: mode === "delete" ? [] : lineRows(str(a.new_source), "+"),
					},
				],
			},
		];
	}
	return [];
}

/** Calls that can change files. */
export function isFileEdit(
	name: string | undefined,
	protocolKind?: string,
): boolean {
	if (!name || !permitsFileEdit(protocolKind)) return false;
	const k = toolKind(name);
	return k === "edit" || k === "patch" || k === "write" || k === "notebook";
}

/**
 * Did the call change anything: it finished (a result, or the call re-sent
 * as done) and wasn't refused, stopped or failed.
 */
export function applied(call: TranscriptEvent, result?: TranscriptEvent) {
	const t = call.tool;
	if (!t || (!result && !t.done)) return false;
	return toolSucceeded(t) && (!result?.tool || toolSucceeded(result.tool));
}
