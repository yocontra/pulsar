import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { findRepo, MAX_DIFF_BYTES, unavailable } from "../changes/read.ts";
import type { Lane } from "../exec.ts";
import type {
	ChangedFile,
	ChangesMode,
	ChangesSummary,
	FileDiff,
} from "../http/wire.ts";
import { fail } from "../rpc.ts";
import { isFileEdit, pieces } from "../transcripts/edit-pieces.ts";
import { type TranscriptEvent, toolSucceeded } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import type { TranscriptPageResult } from "./transcripts.ts";

export type ChildPage = (
	id: string,
	cursor?: string | null,
) => Promise<TranscriptPageResult>;

/** A polling adapter exposes no file revision. Pin its newest page rather than
 * expiring an idle transcript at an arbitrary wall-clock boundary. */
export function pollRevision(page: TranscriptPageResult) {
	const hash = createHash("sha256").update(String(page.cursor));
	for (const event of page.events)
		hash.update(JSON.stringify([event.id, event.text, event.tool]));
	return hash.digest("base64url");
}

/** The cursor never carries operator-supplied success evidence. When a result crosses a
 * window boundary, only the home node keeps the minimal public outcome for its call. */
type Outcome = "recorded" | "failed" | "created" | "updated" | "completed";
interface HistoryWindow {
	revision: string;
	page: string;
	results: Map<string, Outcome>;
}

export class ChildHistoryWindows {
	private windows = new Map<string, HistoryWindow>();
	private outcomes = 0;

	has(token: string) {
		return this.windows.has(token);
	}
	get(token: string, revision: string) {
		const window = this.windows.get(token);
		if (!window || window.revision !== revision)
			fail(
				"bad_cursor",
				"Child history changed. Open the latest recorded edits.",
			);
		return window;
	}

	save(revision: string, page: string, results: Map<string, Outcome>) {
		const token = createHash("sha256")
			.update(JSON.stringify([revision, page]))
			.digest("base64url");
		const previous = this.windows.get(token);
		if (previous) {
			this.outcomes -= previous.results.size;
			this.windows.delete(token);
		}
		// Under pressure retain the newest continuation so an ongoing scan can advance.
		while (
			this.windows.size &&
			(this.windows.size >= 256 || this.outcomes + results.size > 8192)
		) {
			const key = this.windows.keys().next().value!;
			this.outcomes -= this.windows.get(key)!.results.size;
			this.windows.delete(key);
		}
		this.windows.set(token, { revision, page, results });
		this.outcomes += results.size;
		return token;
	}
}

/** Read only the selected child's own successful tool records. Git establishes the worktree
 * boundary. Its current index and file contents cannot distinguish two writers of one file. */
export async function childChanges(
	agent: Agent,
	mode: ChangesMode,
	lane: Lane,
	page: ChildPage,
	windows: ChildHistoryWindows,
	revision: string,
	token?: string,
	requested?: string,
) {
	const id = agent.id;
	const start = token ? windows.get(token, revision) : null;
	const base = {
		agent: id,
		recordedChild: id,
		hasChanges: false,
		...(token ? { cursor: token } : {}),
	};
	const cwd = agent.cwd;
	const repo = cwd && mode === "worktree" ? await findRepo(cwd, lane) : null;
	if (!cwd || !repo || repo === "failed") {
		const reason = !cwd
			? "no_cwd"
			: mode !== "worktree"
				? "unsupported"
				: repo === "failed"
					? "git_failed"
					: "not_a_repo";
		return { summary: { ...unavailable(mode, reason), ...base }, diff: null };
	}
	const canonical = await realpath(cwd).catch(() => null);
	if (!canonical)
		return { summary: { ...unavailable(mode, "no_cwd"), ...base }, diff: null };
	const pathInRepo = (path: string, folder: string) => {
		if (
			!path ||
			/\p{Cc}/u.test(path) ||
			/^[a-z][\w+.-]*:\/\//i.test(path) ||
			!isAbsolute(folder)
		)
			return null;
		const target = resolve(folder, path);
		const normalized = target.startsWith(cwd + sep)
			? resolve(canonical, relative(cwd, target))
			: target;
		const key = relative(repo.root, normalized);
		return key &&
			!isAbsolute(key) &&
			!key.split(sep).some((p) => p === ".." || p === ".git")
			? key
			: null;
	};
	const pages: TranscriptEvent[][] = [];
	let cursor: string | null = start?.page ?? null;
	const visited = new Set<string>();
	for (let n = 0; n < 8; n++) {
		if (cursor) visited.add(cursor);
		const data = await page(id, cursor);
		if (!data.available)
			return {
				summary: { ...unavailable(mode, "unsupported"), ...base },
				diff: null,
			};
		pages.unshift(data.events);
		if (!data.cursor || visited.has(data.cursor)) {
			cursor = null;
			break;
		}
		cursor = data.cursor;
	}
	const events = new Map<string, TranscriptEvent>();
	for (const event of pages.flat())
		if (!event.sidechain) events.set(event.id, event);
	const results = new Map(start?.results);
	for (const event of Array.from(events.values()).reverse()) {
		const tool = event.tool;
		if (
			event.kind !== "tool_result" ||
			!tool?.callId ||
			results.has(tool.callId)
		)
			continue;
		results.set(
			tool.callId,
			!toolSucceeded(tool)
				? "failed"
				: tool.detail?.edits
					? "recorded"
					: /updated|overwr/i.test(event.text)
						? "updated"
						: /creat|new file/i.test(event.text)
							? "created"
							: "completed",
		);
	}
	const rows = new Map<string, ChangedFile>();
	const hashes = new Map<string, ReturnType<typeof createHash>>();
	let patch = "";
	let fileLines = true;
	let tooLarge = false;
	const calls = new Map(
		Array.from(events.values())
			.filter((e) => e.kind === "tool_call" && e.tool)
			.map((e) => [e.tool!.callId, e]),
	);
	for (const event of events.values()) {
		const tool = event.tool;
		if (!tool) continue;
		const explicit = tool.detail?.edits;
		const result = results.get(tool.callId);
		const call = calls.get(tool.callId)?.tool;
		if (event.kind === "tool_result") {
			if (
				!explicit?.length ||
				!toolSucceeded(tool) ||
				(call && !toolSucceeded(call))
			)
				continue;
		} else if (event.kind === "tool_call") {
			results.delete(tool.callId);
			if (result === "recorded") continue;
		} else continue;
		if (!explicit && !isFileEdit(tool.name, tool.protocolKind)) continue;
		if (
			(event.kind === "tool_call" && !result && !tool.done) ||
			result === "failed" ||
			!toolSucceeded(tool)
		)
			continue;
		for (const piece of pieces(tool.name, tool.input, result, explicit)) {
			const folder = tool.cwd ?? call?.cwd ?? canonical;
			const from = pathInRepo(piece.path, folder);
			const path = piece.moveTo ? pathInRepo(piece.moveTo, folder) : from;
			if (!path || !from) continue;
			const status =
				piece.status === "written"
					? "modified"
					: piece.status === "moved"
						? "renamed"
						: piece.status;
			const row = rows.get(path) ?? {
				path,
				status,
				staged: false,
				unstaged: false,
				binary: false,
				added: 0,
				removed: 0,
				key: "",
			};
			row.status = status;
			if (
				explicit?.some(
					(f) => f.path === (piece.moveTo ?? piece.path) && !f.patch,
				)
			) {
				row.added = null;
				row.removed = null;
			}
			if (piece.moveTo) row.oldPath = from;
			rows.set(path, row);
			const hash = hashes.get(path) ?? createHash("sha256");
			hashes.set(path, hash);
			hash.update(event.id).update(status);
			for (const hunk of piece.hunks) {
				const lines = hunk.rows;
				const adds = lines.filter((r) => r.sign === "+").length;
				const dels = lines.filter((r) => r.sign === "-").length;
				if (row.added !== null) row.added += adds;
				if (row.removed !== null) row.removed += dels;
				if (!lines.length) continue;
				// Preserve a provider's actual unified hunk header. Other tools return snippets.
				const nativeHeader = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(
					hunk.label,
				);
				if (path === requested && (!nativeHeader || !explicit?.length))
					fileLines = false;
				const header = nativeHeader
					? hunk.label
					: `@@ -1,${lines.length - adds} +1,${lines.length - dels} @@${hunk.label ? ` ${hunk.label}` : ""}`;
				const text = [header, ...lines.map((r) => r.sign + r.text), ""].join(
					"\n",
				);
				hash.update(text);
				if (path === requested && !tooLarge) {
					patch += text;
					if (Buffer.byteLength(patch) > MAX_DIFF_BYTES) {
						tooLarge = true;
						patch = "";
					}
				}
			}
		}
	}
	const files = [...rows.values()].sort((a, b) => a.path.localeCompare(b.path));
	for (const row of files) row.key = hashes.get(row.path)!.digest("hex");
	const row = requested === undefined ? undefined : rows.get(requested);
	const diff: FileDiff | null = row
		? {
				recordedChild: id,
				...(token ? { cursor: token } : {}),
				path: row.path,
				...(row.oldPath ? { oldPath: row.oldPath } : {}),
				key: row.key,
				status: row.status,
				binary: false,
				tooLarge,
				patch: patch || null,
				...(patch && fileLines && { recordedFileLines: true as const }),
			}
		: null;
	// Carry only unmatched call IDs and their outcomes across windows.
	const nextCursor = cursor
		? windows.save(revision, cursor, results)
		: undefined;
	const summary: ChangesSummary = {
		mode,
		branch: null,
		head: null,
		upstream: null,
		base: null,
		...base,
		available: true,

		repo: basename(repo.root),
		root: repo.root,
		files: files.slice(0, 500),
		total: files.length,
		truncated: files.length > 500,
		hasChanges: files.length > 0,
		...(nextCursor
			? { changesHistoryIncomplete: true as const, nextCursor }
			: {}),
		added: files.reduce((n, r) => n + (r.added ?? 0), 0),
		removed: files.reduce((n, r) => n + (r.removed ?? 0), 0),
		stamp: createHash("sha256")
			.update(JSON.stringify([files, nextCursor]))
			.digest("hex"),
	};
	return { summary, diff };
}
