import type { Format } from "./txcript.ts";

// biome-ignore lint/suspicious/noExplicitAny: native session rows have no schema
type Row = Record<string, any>;

function rows(text: string): Row[] {
	const out: Row[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		// The last line of a live session can be incomplete.
		try {
			const row = JSON.parse(line);
			if (row && typeof row === "object") out.push(row);
		} catch {}
	}
	return out;
}

const jsonl = (list: Row[]) => list.map((r) => JSON.stringify(r)).join("\n");

const blocks = (row: Row): Row[] =>
	Array.isArray(row.message?.content) ? row.message.content : [];

const ofType = (row: Row, type: string) =>
	blocks(row).filter((b) => b?.type === type);

/** The path from the newest entry to the root, oldest first. */
function branch(list: Row[], leaf: Row, id: string, parent: string): Row[] {
	const byId = new Map(list.map((r) => [r[id], r]));
	const seen = new Set<Row>();
	for (let r: Row | undefined = leaf; r && !seen.has(r); )
		[, r] = [seen.add(r), r[parent] ? byId.get(r[parent]) : undefined];
	return [...seen].reverse();
}

/**
 * What the next turn of a Claude Code session reads: the active branch, from
 * the last compaction on. Claude Code writes each block of one response as its
 * own row, and parallel tool results hang off their own call, so a walk by
 * parent alone loses some of them.
 */
function claude(text: string): string {
	const all = rows(text).filter((r) => !r.isSidechain);
	const talk = (r: Row) =>
		(r.type === "user" || r.type === "assistant") && !!r.message;
	const leaf = all.findLast((r) => talk(r) && r.uuid);
	if (!leaf) return "";
	const path = branch(all, leaf, "uuid", "parentUuid");
	const on = new Set(path);

	const boundary = path.findLast((r) => r.subtype === "compact_boundary");
	const kept: string[] =
		boundary?.compactMetadata?.preservedMessages?.uuids ?? [];
	const keptIds = new Set(kept);
	const keptRows = all.filter((r) => keptIds.has(r.uuid) && talk(r));

	const responses = new Set(
		[...path, ...keptRows]
			.filter((r) => r.type === "assistant")
			.map((r) => r.message?.id)
			.filter(Boolean),
	);
	const start = boundary ? all.indexOf(boundary) : 0;
	const member = (r: Row) =>
		on.has(r) || (r.type === "assistant" && responses.has(r.message?.id));
	const calls = new Set(
		all
			.filter((r) => talk(r) && (member(r) || keptIds.has(r.uuid)))
			.flatMap((r) => ofType(r, "tool_use").map((b) => b.id)),
	);
	const answers = (r: Row) =>
		r.type === "user" &&
		ofType(r, "tool_result").some((b) => calls.has(b.tool_use_id));

	const after = all
		.slice(start)
		.filter(
			(r) => talk(r) && !keptIds.has(r.uuid) && (member(r) || answers(r)),
		);
	const summary = after.filter((r) => r.isCompactSummary);
	const rest = after.filter((r) => !r.isCompactSummary);
	// txcript skips the summary, because it expects the full history with it.
	return jsonl([
		...summary.map(({ isCompactSummary: _, ...r }) => r),
		...keptRows,
		...rest,
	]);
}

// Codex adds these to the history as user messages. They describe the source
// session, and the target harness adds its own.
const CODEX_CONTEXT =
	/^\s*(?:# AGENTS\.md instructions|<(?:environment_context|user_instructions|codex_internal_context|permissions instructions|turn_aborted|skills_instructions|apps_instructions|plugins_instructions|collaboration_mode)\b)/;

function codexUser(payload: Row): Row | null {
	const content = (payload.content ?? []).filter(
		(b: Row) => !(typeof b?.text === "string" && CODEX_CONTEXT.test(b.text)),
	);
	return content.length ? { ...payload, content } : null;
}

/**
 * The model-visible items of a Codex rollout. A compaction can replace them;
 * when its summary is encrypted, only the full history is readable.
 */
function codex(text: string): { text: string; images: Map<string, Row[]> } {
	const all = rows(text);
	const meta = all.find((r) => r.type === "session_meta");
	const images = new Map<string, Row[]>();
	let items: Row[] = [];
	const item = (payload: Row, timestamp: string) => {
		if (payload?.type === "message") {
			if (payload.role !== "user" && payload.role !== "assistant") return;
			const kept = payload.role === "user" ? codexUser(payload) : payload;
			if (kept) items.push({ timestamp, type: "response_item", payload: kept });
			return;
		}
		if (!/_call(?:_output)?$/.test(payload?.type ?? "")) return;
		if (!Array.isArray(payload.output))
			return void items.push({ timestamp, type: "response_item", payload });
		// txcript reads only text output, but Codex writes a list of parts.
		const parts: Row[] = payload.output;
		const pictures = parts.filter((p) => p?.type === "input_image");
		if (pictures.length) images.set(payload.call_id, pictures);
		items.push({
			timestamp,
			type: "response_item",
			payload: {
				...payload,
				output: parts
					.map((p) => (typeof p?.text === "string" ? p.text : ""))
					.filter(Boolean)
					.join("\n"),
			},
		});
	};
	for (const r of all) {
		if (r.type === "response_item") item(r.payload, r.timestamp);
		else if (r.type === "compacted") {
			const history: Row[] | undefined = r.payload?.replacement_history;
			if (!history?.length || history.some((i) => i.type === "compaction"))
				continue;
			items = [];
			for (const payload of history) item(payload, r.timestamp);
		} else if (
			r.type === "event_msg" &&
			r.payload?.type === "thread_rolled_back"
		) {
			const turns = items.flatMap((i, n) =>
				i.payload.type === "message" && i.payload.role === "user" ? [n] : [],
			);
			const cut = turns.at(-Number(r.payload.num_turns));
			if (cut !== undefined) items = items.slice(0, cut);
			else if (r.payload.num_turns > 0) items = [];
		}
	}
	return { text: jsonl([...(meta ? [meta] : []), ...items]), images };
}

/** The active branch of a pi or omp session, from the last compaction on. */
function pi(text: string): string {
	const all = rows(text);
	const head = all.find((r) => r.type === "session");
	const leaf = all.findLast((r) => r.id && r.type !== "session");
	if (!head || !leaf) return "";
	let path = branch(
		all.filter((r) => r.type !== "session"),
		leaf,
		"id",
		"parentId",
	);
	const at = path.findLastIndex((r) => r.type === "compaction");
	if (at >= 0) {
		const c = path[at]!;
		const from = path.findIndex((r) => r.id === c.firstKeptEntryId);
		path = [
			{
				type: "message",
				id: c.id,
				parentId: null,
				timestamp: c.timestamp,
				message: {
					role: "user",
					content: [{ type: "text", text: String(c.summary ?? "") }],
					timestamp: Date.parse(c.timestamp),
				},
			},
			...(from >= 0 && from < at ? path.slice(from, at) : []),
			...path.slice(at + 1),
		];
	}
	let parentId: string | null = null;
	const talk = path
		.filter(
			(r) =>
				r.type === "message" &&
				["user", "assistant", "toolResult", "bashExecution"].includes(
					r.message?.role,
				),
		)
		.map((r) => {
			const row = { ...r, parentId };
			parentId = r.id;
			return row;
		});
	return jsonl([head, ...talk]);
}

/** Native session text that has only what the model reads on the next turn. */
export function activeContext(
	text: string,
	from: Format,
): { text: string; images: Map<string, Row[]> } {
	if (from === "codex") return codex(text);
	return {
		text: from === "pi" ? pi(text) : claude(text),
		images: new Map(),
	};
}
