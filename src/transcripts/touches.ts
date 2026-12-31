import { scriptTools } from "./command.ts";
import { toolKind } from "./describe.ts";
import { applied } from "./edit-pieces.ts";
import type { TranscriptEvent } from "./types.ts";

export interface Touch {
	event?: string;
	path: string;
	at: number;
	verb: string;
}

export interface AgentWork {
	touches: Touch[];
	lastText: string | null;
	lastTextAt: number | null;
}

const EDIT_TOOLS = new Set([
	"edit",
	"multiedit",
	"str_replace",
	"str_replace_editor",
	"str_replace_based_edit_tool",
	"notebookedit",
	"notebook_edit",
	"edit_file",
	"replace",
]);
const WRITE_TOOLS = new Set(["write", "create", "write_file", "create_file"]);
const PATCH_TOOLS = new Set(["apply_patch", "patch", "multi_patch"]);
const SHELL_TOOLS = new Set([
	"bash",
	"shell",
	"exec_command",
	"local_shell",
	"exec",
]);

function record(v: unknown): Record<string, unknown> | null {
	return v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v ? v : undefined;
}

function resolvePath(path: string, cwd: string | null): string {
	const windows = (value: string) =>
		/^[a-z]:[\\/]/i.test(value) || value.startsWith("\\\\");
	if (path.startsWith("/") || windows(path) || !cwd) return path;
	const win = windows(cwd);
	const combined = `${cwd}/${path}`;
	const parts = (win ? combined.replaceAll("\\", "/") : combined).split("/");
	const out: string[] = [];
	for (const p of parts) {
		if (p === "..") out.pop();
		else if (p && p !== ".") out.push(p);
	}
	const prefix = win ? (cwd.startsWith("\\\\") ? "//" : "") : "/";
	return prefix + out.join("/");
}

export function patchFiles(patch: string): { path: string; verb: string }[] {
	const out: { path: string; verb: string }[] = [];
	for (const raw of patch.split("\n")) {
		// A leading space marks a context line, which can quote a header.
		const line = raw.trimEnd();
		const m = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(line);
		if (m)
			out.push({
				path: m[2]!.trim(),
				verb:
					m[1] === "Add" ? "Wrote" : m[1] === "Delete" ? "Deleted" : "Patched",
			});
		const moved = /^\*\*\* Move to: (.+)$/.exec(line);
		if (moved) out.push({ path: moved[1]!.trim(), verb: "Wrote" });
	}
	return out;
}

export function callTouches(
	name: string,
	input: unknown,
	cwd: string | null,
): { path: string; verb: string }[] {
	const lower = name.toLowerCase();
	const nested = scriptTools(name, input).flatMap((s) =>
		s.computed ? [] : callTouches(s.tool, s.input, cwd),
	);
	if (nested.length) return nested;
	const args = record(input) ?? {};
	const path =
		str(args.file_path) ??
		str(args.path) ??
		str(args.filePath) ??
		str(args.notebook_path) ??
		str(args.target_file);
	let found: { path: string; verb: string }[] = [];
	if (EDIT_TOOLS.has(lower) && path) found = [{ path, verb: "Edited" }];
	else if (WRITE_TOOLS.has(lower) && path) found = [{ path, verb: "Wrote" }];
	else if (PATCH_TOOLS.has(lower)) {
		const patch =
			typeof input === "string"
				? input
				: (str(args.input) ?? str(args.patch) ?? str(args.patchText) ?? "");
		found = patchFiles(patch);
		if (!found.length && path) found = [{ path, verb: "Patched" }];
	} else if (SHELL_TOOLS.has(lower)) {
		const cmd =
			args.command ?? args.cmd ?? (typeof input === "string" ? input : "");
		const text = Array.isArray(cmd) ? cmd.join("\n") : (str(cmd) ?? "");
		if (
			/(?:^|[;&|\n])\s*apply_patch(?:\s|$)/.test(text) &&
			text.includes("*** Begin Patch")
		)
			found = patchFiles(text);
	}
	return found.map((f) => ({ ...f, path: resolvePath(f.path, cwd) }));
}

export function confirmedTouches(
	e: TranscriptEvent,
	result: TranscriptEvent | undefined,
	cwd: string | null,
) {
	if (!e.tool || !applied(e, result)) return [];
	const dir = e.tool.cwd ?? cwd;
	const edits = result?.tool?.detail?.edits ?? e.tool.detail?.edits;
	const kind = toolKind(e.tool.name, e.tool.protocolKind);
	const name =
		kind === "edit" ||
		kind === "write" ||
		kind === "patch" ||
		kind === "shell" ||
		kind === "notebook"
			? kind === "notebook"
				? "notebookedit"
				: kind
			: e.tool.name;
	return edits
		? edits.flatMap((edit) => [
				...(edit.oldPath
					? [{ path: resolvePath(edit.oldPath, dir), verb: "Moved" }]
					: []),
				{
					path: resolvePath(edit.path, dir),
					verb: edit.status === "deleted" ? "Deleted" : "Edited",
				},
			])
		: callTouches(name, e.tool.input, dir);
}

export function workFrom(
	events: TranscriptEvent[],
	cwd: string | null,
	maxTouches = 100,
): AgentWork {
	const byPath = new Map<string, Touch>();
	let lastText: string | null = null;
	let lastTextAt: number | null = null;
	const key = (e: TranscriptEvent) =>
		JSON.stringify([e.sidechain, e.tool?.callId]);
	const results = new Map(
		events
			.filter((e) => e.kind === "tool_result" && e.tool)
			.map((e) => [key(e), e]),
	);
	for (const e of events) {
		const result = results.get(key(e));
		if (e.kind === "tool_call") {
			for (const t of confirmedTouches(e, result, cwd)) {
				const prev = byPath.get(t.path);
				if (!prev || prev.at <= e.ts)
					byPath.set(t.path, {
						path: t.path,
						verb: t.verb,
						at: e.ts,
						event: e.id,
					});
			}
		}
		if (
			e.role === "assistant" &&
			e.kind === "text" &&
			!e.sidechain &&
			e.text.trim() &&
			(lastTextAt === null || e.ts >= lastTextAt)
		) {
			lastText = e.text
				.trim()
				.split(/\n\s*\n/)[0]!
				.slice(0, 280);
			lastTextAt = e.ts;
		}
	}
	const touches = [...byPath.values()]
		.sort((a, b) => b.at - a.at)
		.slice(0, maxTouches);
	return { touches, lastText, lastTextAt };
}
