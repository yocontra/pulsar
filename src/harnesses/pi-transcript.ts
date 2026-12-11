import { parsePush } from "../push-frame.ts";
import { toolPath } from "../transcripts/describe.ts";
import { recordedEdits } from "../transcripts/recorded-edits.ts";
import {
	attachImages,
	backgroundJob,
	callEvent,
	contentImages,
	contentText,
	jsonLines,
	obj,
	pushEvent,
	resultEvents,
	str,
	stripTags,
	summarizeCall,
	toMs,
} from "../transcripts/summary.ts";
import type {
	ParseState,
	ToolDetail,
	TranscriptEvent,
} from "../transcripts/types.ts";

const XD_PREFIX = "xd://";
const XD_HELP = /^\s*(\?|help)?\s*$/i;
const XD_SPLITS = "ompXdSplits";

function xdDevice(path: unknown): string | null {
	if (typeof path !== "string") return null;
	const p = path.trim();
	if (p.slice(0, XD_PREFIX.length).toLowerCase() !== XD_PREFIX) return null;
	const name = p.slice(XD_PREFIX.length);
	return name && !/[/?#:]/.test(name) ? name : null;
}

function xdSplits(state: ParseState): Map<string, string> {
	state.flags[XD_SPLITS] ??= new Map<string, string>();
	return state.flags[XD_SPLITS] as Map<string, string>;
}

function xdCall(state: ParseState, name: string, input: unknown) {
	if (name.toLowerCase() !== "write") return null;
	const args = obj(input);
	const device = xdDevice(args?.path);
	if (!device) return null;
	const content = typeof args?.content === "string" ? args.content : "";
	if (XD_HELP.test(content))
		return { name: "read", input: { path: `${XD_PREFIX}${device}` } };
	let parsed: Record<string, unknown> = { content };
	try {
		const raw = obj(JSON.parse(content));
		if (raw) {
			const { i: _intent, ...rest } = raw;
			parsed = rest;
		}
	} catch {}
	const tool =
		/^mcp__/i.test(device) && !device.slice(5).includes("__")
			? (xdSplits(state).get(device.toLowerCase()) ?? device)
			: device;
	return { name: tool, input: parsed };
}

function xdResult(state: ParseState, callId: string, details: unknown): void {
	const xdev = obj(obj(details)?.xdev);
	const pending = xdev ? state.calls.get(callId) : undefined;
	if (!xdev || !pending) return;
	const inner = obj(xdev.inner);
	const server = str(inner?.serverName);
	const tool = str(inner?.mcpToolName);
	const device = str(xdev.tool);
	let name = pending.name;
	if (xdev.mode === "help" && device) name = "read";
	else if (server && tool) {
		name = `mcp__${server}__${tool}`;
		if (device) xdSplits(state).set(device.toLowerCase(), name);
	}
	const input =
		name === "read" && device
			? { path: `${XD_PREFIX}${device}` }
			: (obj(xdev.args) ?? pending.input);
	if (name === pending.name && input === pending.input) return;
	const tool0 = pending.event.tool;
	state.calls.set(callId, {
		...pending,
		name,
		input,
		event: {
			...pending.event,
			...(tool0 && {
				tool: {
					...tool0,
					name,
					input,
					summary: summarizeCall(name, input, state.cwd),
				},
			}),
		},
	});
}

function ompDetail(
	tool: string | undefined,
	details: unknown,
	path?: string,
): ToolDetail | undefined {
	const d = obj(details);
	if (!d) return undefined;
	const num = (v: unknown) =>
		typeof v === "number" && Number.isFinite(v) ? v : undefined;
	if (tool === "grep" && num(d.matchCount) !== undefined)
		return { count: num(d.matchCount) };
	if (tool === "glob" && num(d.fileCount) !== undefined)
		return { count: num(d.fileCount) };
	if (tool === "bash" && num(d.exitCode) !== undefined)
		return { exitCode: num(d.exitCode) };
	if (d.interrupted === true || d.cancelled === true || d.canceled === true)
		return { interrupted: true };
	if (tool === "edit") {
		const edits = recordedEdits(d, path);
		return edits ? { edits } : undefined;
	}
	return undefined;
}

function backgroundResult(
	rec: Record<string, unknown>,
	id: string,
): TranscriptEvent {
	const raw = contentText(rec.content)
		.trim()
		.replace(/^<system-notice>\s*|\s*<\/system-notice>$/g, "");
	const firstLine = raw.split("\n", 1)[0] ?? "";
	const header =
		/^Background job ([\w.-]+)(?: \([^\n]*\))? (?:has )?(completed|failed|cancelled)\.[ \t]*$/im.exec(
			firstLine,
		);
	const batch = /^\d+ background jobs have completed\.[^\n]*/i.test(raw);
	const entries = obj(rec.details)?.jobs;
	const jobs = Array.isArray(entries) ? entries : [];
	const job = jobs.length === 1 ? obj(jobs[0]) : null;
	const jobId = str(job?.jobId) ?? header?.[1];
	const status = str(job?.status) ?? header?.[2];
	const normStatus = (s: unknown) =>
		s === "failed"
			? "failed"
			: s === "cancelled" || s === "canceled"
				? "cancelled"
				: s === "completed"
					? "completed"
					: "finished";
	let outcome = normStatus(status);
	const count = jobs.length > 1 ? jobs.length : null;
	let summary = count
		? `${count} background jobs finished`
		: batch
			? "Background jobs finished"
			: `Background job${jobId && /^[\w.-]{1,80}$/.test(jobId) ? ` ${jobId}` : ""} ${outcome}`;
	if (count) {
		const statuses = jobs.map((entry) => obj(entry)?.status);
		const failed = statuses.filter((s) => s === "failed").length;
		const cancelled = statuses.filter(
			(s) => s === "cancelled" || s === "canceled",
		).length;
		if (failed) summary += ` · ${failed} failed`;
		if (cancelled) summary += ` · ${cancelled} cancelled`;
		if (failed) outcome = "failed";
		else if (cancelled) outcome = "cancelled";
	}
	const body = (header || batch ? raw.slice(firstLine.length).trimStart() : raw)
		.replace(/^Resume your work using the result below\.\s*/, "")
		.trim();
	return backgroundJob({ id, ts: toMs(rec.timestamp) }, summary, outcome, body);
}

/** pi / omp session lines. */
export function parsePi(chunk: string, state: ParseState): TranscriptEvent[] {
	const out: TranscriptEvent[] = [];
	for (const rec of jsonLines(chunk)) {
		const id = str(rec.id);
		if (!id) continue;
		if (rec.type === "compaction") {
			out.push({
				id,
				ts: toMs(rec.timestamp),
				role: "system",
				kind: "system",
				subtype: "compacted",
				text: str(rec.shortSummary)?.trim() || "Conversation compacted",
			});
			continue;
		}
		if (rec.type === "custom_message") {
			if (rec.customType === "irc:incoming") {
				const details = obj(rec.details);
				const from = str(details?.from);
				const text =
					str(details?.message) ?? stripTags(contentText(rec.content));
				if (text.trim())
					out.push({
						id,
						ts: toMs(rec.timestamp),
						role: "peer",
						kind: "peer",
						text,
						...(from && { from }),
					});
			} else if (rec.customType === "async-result") {
				out.push(backgroundResult(rec, id));
			} else if (rec.customType === "pulsar") {
				const raw = contentText(rec.content);
				const push = parsePush(raw);
				const from = str(obj(rec.details)?.from);
				out.push(
					push
						? pushEvent({ id, ts: toMs(rec.timestamp) }, push)
						: {
								id,
								ts: toMs(rec.timestamp),
								role: "peer",
								kind: "peer",
								text: raw,
								...(from && { from }),
							},
				);
			}
			continue;
		}
		if (rec.type !== "message") continue;
		const message = obj(rec.message);
		if (!message) continue;
		const ts = toMs(rec.timestamp, toMs(message.timestamp));
		switch (message.role) {
			case "user": {
				const text = contentText(message.content);
				if (!text.trim()) break;
				const event: TranscriptEvent = {
					id,
					ts,
					role: "user",
					kind: "text",
					text,
				};
				attachImages(
					state,
					event,
					contentImages(message.content, ["message", "content"]),
				);
				out.push(event);
				break;
			}
			case "system": {
				const text = contentText(message.content);
				if (!message.sections && text.trim())
					out.push({ id, ts, role: "system", kind: "system", text });
				break;
			}
			case "toolResult": {
				const callId = str(message.toolCallId);
				if (!callId) break;
				xdResult(state, callId, message.details);
				const isError =
					typeof message.isError === "boolean" ? message.isError : undefined;
				const events = resultEvents(
					state,
					{ id, ts },
					callId,
					contentText(message.content),
					isError,
					str(message.toolName),
					ompDetail(
						str(message.toolName),
						message.details,
						toolPath(state.calls.get(callId)?.event.tool?.input),
					),
				);
				attachImages(
					state,
					events.at(-1),
					contentImages(message.content, ["message", "content"]),
				);
				out.push(...events);
				break;
			}
			case "assistant": {
				if (!Array.isArray(message.content)) break;
				const model = str(message.model);
				const withModel = model ? { model } : {};
				message.content.forEach((part, i) => {
					const p = obj(part);
					if (!p) return;
					const base = { id: `${id}#${i}`, ts, ...withModel };
					if (p.type === "text" && str(p.text)?.trim())
						out.push({
							...base,
							role: "assistant",
							kind: "text",
							text: p.text as string,
						});
					else if (p.type === "thinking")
						out.push(
							str(p.thinking)?.trim()
								? {
										...base,
										role: "assistant",
										kind: "thinking",
										text: p.thinking as string,
									}
								: {
										...base,
										role: "assistant",
										kind: "thinking",
										subtype: "hidden",
										text: "",
									},
						);
					else if (p.type === "toolCall" && str(p.id) && str(p.name)) {
						const call = xdCall(state, p.name as string, p.arguments) ?? {
							name: p.name as string,
							input: p.arguments,
						};
						out.push(
							callEvent(state, base, call.name, p.id as string, call.input),
						);
					}
				});
				break;
			}
		}
	}
	return out;
}
