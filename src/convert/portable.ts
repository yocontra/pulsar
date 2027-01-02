import type { Block, Common, Format, Message } from "./txcript.ts";

type Result = Extract<Block, { type: "tool_result" }>;
type Image = Extract<Block, { type: "image" }>;

/** Providers refuse other characters and longer ids. */
const safeId = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
const safeName = (name: string) =>
	name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "tool";

function dataUrl(url: unknown): Image | null {
	const m = /^data:([^;,]+);base64,(.+)$/s.exec(String(url ?? ""));
	return m
		? {
				type: "image",
				source: { type: "base64", media_type: m[1]!, data: m[2]! },
			}
		: null;
}

/** Splits the output of a tool into text and the images in it. */
function output(content: unknown): { text: string; images: Image[] } {
	if (typeof content === "string") return { text: content, images: [] };
	if (!Array.isArray(content))
		return { text: JSON.stringify(content ?? ""), images: [] };
	const images: Image[] = [];
	const text: string[] = [];
	for (const part of content) {
		if (typeof part?.text === "string") text.push(part.text);
		else if (part?.type === "image" && part.source?.type === "base64")
			images.push({ type: "image", source: part.source });
		else if (part?.type === "image" && part.data)
			images.push({
				type: "image",
				source: {
					type: "base64",
					media_type: part.mimeType ?? "image/png",
					data: part.data,
				},
			});
		else text.push(JSON.stringify(part));
	}
	return { text: text.join("\n"), images };
}

/**
 * Makes a conversation valid for any provider, without a change to its words:
 * - reasoning goes, because its signature is valid only for its own provider
 * - each tool call has one result directly after it, with a unique id
 * - models, usage and limits of the source go, so the target uses its own
 */
export function portable(
	source: Common,
	to: Format,
	pictures: ReadonlyMap<string, readonly { image_url?: unknown }[]> = new Map(),
): Message[] {
	// An id can occur again later, so pair each result with the newest open call.
	const open = new Map<string, string>();
	const results = new Map<string, { result: Result; images: Image[] }>();
	let n = 0;
	const turns: Message[] = [];
	for (const m of source.messages) {
		const content: Block[] = [];
		for (const b of m.content) {
			if (b.type === "text") {
				if (b.text.trim()) content.push(b);
			} else if (b.type === "image") content.push(b);
			else if (b.type === "tool_use") {
				const command = b.tool.name === "Command" || b.tool.name[0] === "/";
				if (command || m.role === "user") {
					// A slash command that the user ran in the source harness.
					const name = String(b.tool.command ?? b.tool.name);
					const args = b.tool.args ? ` ${b.tool.args}` : "";
					content.push({ type: "text", text: `${name}${args}` });
					continue;
				}
				const id = `${safeId(b.id)}_${(n++).toString(36)}`;
				open.set(b.id, id);
				content.push({ ...b, id, tool: tool(b.tool, to) });
			} else if (b.type === "tool_result") {
				const id = open.get(b.tool_use_id);
				if (!id) continue;
				open.delete(b.tool_use_id);
				const { text, images } = output(b.content);
				for (const p of pictures.get(b.tool_use_id) ?? []) {
					const image = dataUrl(p.image_url);
					if (image) images.push(image);
				}
				results.set(id, {
					result: {
						type: "tool_result",
						tool_use_id: id,
						content: text || "(no output)",
						...(b.is_error ? { is_error: true } : {}),
					},
					images,
				});
			} else if (b.type === "artifact")
				content.push({ type: "text", text: JSON.stringify(b.artifact) });
		}
		// A user turn with only results is now empty, but it still ends the calls.
		if (content.length || m.role === "user")
			turns.push({
				role: m.role,
				content,
				timestamp: m.timestamp,
				...(m.role === "assistant" && {
					stop_reason: content.some((b) => b.type === "tool_use")
						? "tool_use"
						: "end_turn",
				}),
			});
	}

	const out: Message[] = [];
	let calls: string[] = [];
	const flush = (timestamp: string) => {
		if (!calls.length) return;
		const images: Image[] = [];
		const content: Block[] = calls.map((id) => {
			const found = results.get(id);
			if (found) images.push(...found.images);
			return (
				found?.result ?? {
					type: "tool_result",
					tool_use_id: id,
					content: "[The tool call was interrupted before it had a result.]",
					is_error: true,
				}
			);
		});
		out.push({ role: "user", content, timestamp });
		// Tool results must come first and alone; some formats drop the rest.
		if (images.length) out.push({ role: "user", content: images, timestamp });
		calls = [];
	};
	for (const turn of turns) {
		if (turn.role === "user") flush(turn.timestamp);
		const last = out.at(-1);
		if (turn.role === "assistant" && last?.role === "assistant" && calls.length)
			if (turn.content.some((b) => b.type !== "tool_use"))
				flush(turn.timestamp);
		if (turn.content.length) out.push(turn);
		for (const b of turn.content) if (b.type === "tool_use") calls.push(b.id);
	}
	flush(out.at(-1)?.timestamp ?? source.meta.timestamp);
	return out;
}

type Tool = Extract<Block, { type: "tool_use" }>["tool"];

function tool(t: Tool, to: Format): Tool {
	if (t.name !== "Raw") return t;
	const input = t.input;
	const object = !!input && typeof input === "object" && !Array.isArray(input);
	return {
		...t,
		tool_name: safeName(String(t.tool_name)),
		// Codex has free-text tools. The other formats need an object.
		input: object ? input : { input: input ?? "" },
		...(to === "codex" && object ? { input } : {}),
	};
}
