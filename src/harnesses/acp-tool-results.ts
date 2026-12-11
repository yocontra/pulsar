import { createHash, randomUUID } from "node:crypto";
import type { SessionUpdate, ToolCallContent } from "@agentclientprotocol/sdk";
import { createTwoFilesPatch, OMIT_HEADERS } from "diff";
import { permitsFileEdit, toolPath } from "../transcripts/describe.ts";
import { MAX_PENDING_CALLS } from "../transcripts/summary.ts";
import type { RecordedEdit, TranscriptEvent } from "../transcripts/types.ts";
import { hash as childKey } from "./acp-child-index.ts";
import { acpContentText } from "./acp-content.ts";
import type { AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import { vibeSpawnId } from "./acp-vibe-children.ts";
import { antigravityToolInput } from "./antigravity-steps.ts";
import { codexSpawnRecipient } from "./codex-spawn.ts";

type Update = Extract<
	SessionUpdate,
	{ sessionUpdate: "tool_call" | "tool_call_update" }
>;
type ToolEvent = Omit<TranscriptEvent, "ts"> & { acpImages?: AcpMediaRef[] };
interface SnapshotChange {
	edit: RecordedEdit;
	emptyAfter: boolean;
	deleteOnly: boolean;
}
interface ToolState {
	callEventId: string;
	name: string;
	title: string;
	rawInput?: unknown;
	path?: string;
	inputTruncated: boolean;
	content: string;
	changes?: SnapshotChange[];
	attachments?: AcpMediaRef[];
	raw: string;
	kind?: Update["kind"];
	exitCode?: number;
	permissionScope?: symbol;
}

/** ACP v1 diff fields describe complete snapshots; compute bounded patches up front. */
function snapshotChanges(content: ToolCallContent[], limit: number) {
	const changes: SnapshotChange[] = [];
	let work = 256 * 1024;
	const deadline = performance.now() + 50;
	let hasDiff = false,
		bytes = Math.min(limit, 32 * 1024),
		rows = 512;
	for (const block of content) {
		if (block.type !== "diff") continue;
		hasDiff = true;
		const { path, oldText: old, newText: next } = block;
		if (
			typeof path !== "string" ||
			!path ||
			path.length > 4096 ||
			/\p{Cc}/u.test(path) ||
			(old != null && typeof old !== "string") ||
			(typeof next !== "string" && next !== null) ||
			(old == null && next == null) ||
			(old === next && old !== "")
		)
			continue;
		const before = old ?? "",
			after = next ?? "";
		const pathBytes = Buffer.byteLength(path);
		if (pathBytes > bytes) break;
		bytes -= pathBytes;
		const edit: RecordedEdit = {
			path,
			status: old == null ? "added" : "modified",
		};
		if (
			before !== after &&
			bytes > 0 &&
			rows > 0 &&
			before.length + after.length <= work &&
			performance.now() < deadline
		) {
			work -= before.length + after.length;
			const patch = createTwoFilesPatch(
				"",
				"",
				before,
				after,
				undefined,
				undefined,
				{
					headerOptions: OMIT_HEADERS,
					context: 3,
					maxEditLength: 512,
					timeout: Math.max(1, deadline - performance.now()),
				},
			);
			const size = patch ? Buffer.byteLength(patch) : 0;
			const count = patch ? patch.split("\n").length - 1 : 0;
			if (patch && patch.length <= bytes && count <= rows && size <= bytes) {
				edit.patch = patch;
				bytes -= size;
				rows -= count;
			}
		}
		changes.push({
			edit,
			emptyAfter: after === "",
			deleteOnly: next === null || (old === "" && next === ""),
		});
		if (changes.length === 32) break;
	}
	return hasDiff ? changes : undefined;
}

function completedEdits(
	changes: SnapshotChange[] | undefined,
	kind: string | null | undefined,
) {
	if (!changes || !permitsFileEdit(kind)) return;
	const edits: RecordedEdit[] = [];
	for (const { edit, emptyAfter, deleteOnly } of changes) {
		if (kind === "delete") {
			if (emptyAfter && edit.status !== "added")
				edits.push({ ...edit, status: "deleted" });
		} else if (!deleteOnly) edits.push(edit);
	}
	return edits;
}

/** Keep attachments with their call even if the provider sends completion later. */
export function acpToolMedia(
	update: Update,
	writer?: AcpMediaWriter,
): AcpMediaRef[] | undefined {
	if (!writer || !update.content) return undefined;
	const attachments: AcpMediaRef[] = [];
	for (const item of update.content) {
		if (item.type !== "content") continue;
		const ref = writer.save(item.content);
		if (ref) attachments.push(ref);
		if (attachments.length === 32) break;
	}
	return attachments;
}

function readableContent(items: ToolCallContent[], limit: number): string {
	let text = "";
	for (const item of items) {
		const part =
			item.type === "diff"
				? [
						item.path.slice(0, limit),
						"---",
						item.oldText?.slice(0, limit) ?? "",
						"+++",
						item.newText?.slice(0, limit) ?? "",
					].join("\n")
				: item.type === "content"
					? acpContentText(item.content)
					: "";
		if (!part) continue;
		text += (text ? "\n" : "") + part.slice(0, limit + 1 - text.length);
		if (text.length > limit) break;
	}
	return text;
}

const scopedCallId = (raw: string) =>
	raw.length <= 500 && !raw.startsWith("acp-hash:")
		? raw
		: `acp-hash:${createHash("sha256").update(raw).digest("hex")}`;

/** ACP updates replace individual fields. A completion can carry only its status. */
export class AcpToolResults {
	private readonly pending = new Map<string, ToolState>();
	private readonly limit: number;
	private readonly pendingLimit: number;

	constructor(limit: number, pendingLimit = MAX_PENDING_CALLS) {
		this.limit = limit;
		this.pendingLimit = pendingLimit;
	}

	has(id: string): boolean {
		return this.pending.has(scopedCallId(id));
	}

	permissionInput(id: string, scope: symbol | undefined) {
		if (!scope || id.length > 500) return undefined;
		const state = this.pending.get(scopedCallId(id));
		if (state?.permissionScope !== scope) return undefined;
		return {
			input: state.rawInput,
			title: state.title || state.name,
			kind: state.kind,
		};
	}

	apply(
		update: Update,
		harness: string,
		child = false,
		permissionScope?: symbol,
		attachments?: AcpMediaRef[],
	): ToolEvent[] {
		const id = scopedCallId(update.toolCallId);
		const prior = this.pending.get(id);
		const fresh =
			update.sessionUpdate === "tool_call" &&
			permissionScope !== prior?.permissionScope;
		const state: ToolState = (!fresh ? prior : undefined) ?? {
			callEventId: child
				? `acp:child-tool:${createHash("sha256").update(update.toolCallId).digest("hex")}`
				: randomUUID(),
			name: "",
			title: "",
			inputTruncated: false,
			content: "",
			raw: "",
			permissionScope:
				update.sessionUpdate === "tool_call" && id === update.toolCallId
					? permissionScope
					: undefined,
		};
		if (update.name) state.name = update.name.slice(0, 200);
		if (update.title) state.title = update.title.slice(0, 500);
		if (update.kind) state.kind = update.kind;
		const name = state.name || state.title.slice(0, 200) || "ACP tool";
		if (update.rawInput != null) {
			state.inputTruncated =
				Buffer.byteLength(JSON.stringify(update.rawInput)) > this.limit;
			state.rawInput = state.inputTruncated ? undefined : update.rawInput;
		}
		if (update.locations) state.path = update.locations[0]?.path.slice(0, 4096);
		if (update.content) {
			state.content = readableContent(update.content, this.limit);
			state.attachments = attachments;
			state.changes = snapshotChanges(update.content, this.limit);
		}
		if (update.rawOutput != null) {
			const raw = update.rawOutput;
			const shell = state.kind === "execute" || name === "run_command";
			const rec =
				shell && raw && typeof raw === "object" && !Array.isArray(raw)
					? (raw as Record<string, unknown>)
					: null;
			const output = rec?.output ?? rec?.text;
			const code = rec?.exitCode ?? rec?.exit_code;
			state.exitCode =
				typeof code === "number" && Number.isSafeInteger(code)
					? code
					: undefined;
			state.raw = (
				typeof raw === "string"
					? raw
					: typeof output === "string"
						? output
						: JSON.stringify(raw)
			).slice(0, this.limit + 1);
		}
		const done = update.status === "completed" || update.status === "failed";
		const edits =
			update.status === "completed" && (state.exitCode ?? 0) === 0
				? completedEdits(state.changes, state.kind)
				: undefined;
		const vibeChild =
			harness === "mistral-vibe" ? vibeSpawnId(update) : undefined;
		const spawnedChildKey = vibeChild
			? childKey(vibeChild)
			: harness === "codex" && update.status === "completed"
				? codexSpawnRecipient(
						name,
						undefined,
						(state.rawInput as { receiverThreadIds?: unknown } | null)
							?.receiverThreadIds,
					)
				: undefined;
		const detail =
			spawnedChildKey || edits !== undefined || state.exitCode !== undefined
				? {
						...(spawnedChildKey && { spawnedChildKey }),
						...(edits !== undefined && { edits }),
						...(state.exitCode !== undefined && { exitCode: state.exitCode }),
					}
				: undefined;
		const provider = {
			...(state.kind && { protocolKind: state.kind }),
			...(state.title && { title: state.title }),
		};
		const events: ToolEvent[] = [];
		if (
			update.sessionUpdate === "tool_call" ||
			update.name ||
			update.title ||
			update.kind ||
			update.rawInput != null ||
			update.locations
		) {
			let input =
				harness === "antigravity"
					? antigravityToolInput(name, state.rawInput)
					: state.rawInput;
			if (
				state.path &&
				!toolPath(input) &&
				(input == null || (typeof input === "object" && !Array.isArray(input)))
			)
				input = { ...(input as object), path: state.path };
			events.push({
				id: state.callEventId,
				role: "tool",
				kind: "tool_call",
				text: state.title || name,
				tool: {
					name,
					...provider,
					callId: id,
					...(done && { isError: update.status === "failed" }),
					...(done && detail && { detail }),
					input,
					done,
					...(state.inputTruncated && { truncated: true }),
				},
			});
		}
		if (!done) {
			this.pending.set(id, state);
			if (this.pending.size > this.pendingLimit)
				this.pending.delete(this.pending.keys().next().value!);
			return events;
		}
		this.pending.delete(id);
		const text = state.content || state.raw;
		events.push({
			id: `acp:tool:${id}:result`,
			role: "tool",
			kind: "tool_result",
			text: text.slice(0, this.limit),
			...(state.attachments?.length && { acpImages: state.attachments }),
			tool: {
				name,
				...provider,
				callId: id,
				isError: update.status === "failed",
				truncated: text.length > this.limit,
				...(detail && { detail }),
			},
		});
		return events;
	}
}
