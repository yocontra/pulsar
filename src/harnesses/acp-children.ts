import { randomUUID } from "node:crypto";
import { appendFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type {
	ContentBlock,
	SessionUpdate,
	SubagentUpdate,
} from "@agentclientprotocol/sdk";
import type { CommandEntry, InterruptResult } from "../http/wire.ts";
import { parsePush } from "../push-frame.ts";
import { pushEvent } from "../transcripts/summary.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import {
	hash,
	indexFile,
	logFile,
	MAX_CHILDREN,
	type Metadata,
	validId,
} from "./acp-child-index.ts";
import {
	acpContentText,
	acpMessageChunk,
	nextChunkEnd,
} from "./acp-content.ts";
import { acpCommandEntries, acpReportedModel } from "./acp-controls.ts";
import { type AcpMediaRef, AcpMediaWriter } from "./acp-media.ts";
import { AcpPlans, isPlanUpdate } from "./acp-plan.ts";
import { AcpCompactions, conversationTitle } from "./acp-session-info.ts";
import { nextStop, type StopEvent, type StopState } from "./acp-stop-state.ts";
import { AcpToolResults, acpToolMedia } from "./acp-tool-results.ts";
import { acpTranscriptPath } from "./acp-transcript.ts";
import { vibeSpawnId } from "./acp-vibe-children.ts";

const STOP_WAIT_MS = 1500;

export class AcpTurnStop {
	private state: StopState = { at: "idle" };
	private resolve!: (result: InterruptResult) => void;
	private reject!: (error: unknown) => void;
	private readonly answer = new Promise<InterruptResult>((resolve, reject) => {
		this.resolve = resolve;
		this.reject = reject;
	});
	private timer?: ReturnType<typeof setTimeout>;

	send(cancel: () => Promise<void>): Promise<InterruptResult> {
		if (this.step({ type: "send" })) {
			this.timer = setTimeout(
				() => this.step({ type: "timeout" }),
				STOP_WAIT_MS,
			);
			this.timer.unref();
			void cancel().catch((err) => this.step({ type: "rejected" }, err));
		}
		return this.answer;
	}

	ended(reason?: unknown) {
		this.step({
			type: "ended",
			reason: typeof reason === "string" ? reason : "",
		});
	}

	private step(event: StopEvent, error?: unknown) {
		const next = nextStop(this.state, event);
		if (!next) return false;
		this.state = next;
		if (next.at === "answered") this.resolve(next.result);
		else if (next.at === "failed") this.reject(error);
		if (next.at !== "sent") clearTimeout(this.timer);
		return true;
	}
}

const MAX_TEXT = 16 * 1024;
const MAX_MESSAGES = 12;
const MAX_MEDIA = 32;
const MAX_PENDING_TOOLS = 8;
const MAX_QUEUED_BYTES = 2 * 1024 * 1024;
type ChildEvent = Omit<TranscriptEvent, "ts"> & { acpImages?: AcpMediaRef[] };
type Message = {
	sender?: string | null;
	recipient?: string | null;
	text: string;
	attachments: AcpMediaRef[];
};
type Child = {
	parent: string;
	row: Metadata;
	media: AcpMediaWriter;
	canCancel: boolean;
	stop?: AcpTurnStop;
	tools: AcpToolResults;
	permissionScope: symbol;
	commands?: CommandEntry[];
	messages: Map<string, Message>;
	lastChunk?: {
		key: string;
		id: string;
		text: string;
		attachments?: AcpMediaRef[];
	};
};

export class AcpChildren {
	private readonly plans = new AcpPlans();
	private readonly compactions = new AcpCompactions();
	private readonly rootMedia: AcpMediaWriter;
	private readonly rootMessages = new Map<string, Message>();
	private readonly history = new Map<string, Metadata>();
	private readonly children = new Map<string, Child>();
	private readonly root: string;
	private readonly harness: string;
	private readonly onChange: () => void;
	private writes = Promise.resolve();
	private queuedBytes = 0;
	private indexQueued = false;
	private overflowReported = false;

	constructor(
		harness: string,
		root: string,
		onChange: () => void,
		previous: Metadata[] = [],
		rootMedia?: AcpMediaWriter,
	) {
		this.root = root;
		this.rootMedia =
			rootMedia ?? new AcpMediaWriter(acpTranscriptPath(harness, root));
		this.harness = harness;
		this.onChange = onChange;
		for (const row of previous)
			this.history.set(row.key, {
				...row,
				state: "unknown",
				parentMessagePath: undefined,
				requiresAction: false,
				acpCancel: false,
				acpPrompt: false,
				acpSteer: false,
				acpCommands: false,
				controlsRevision: undefined,
			});
	}

	get observed() {
		return this.children.size > 0 || this.history.size > 0;
	}
	announced(id: string) {
		return this.children.has(id);
	}
	ownedBy(id: string, parent: string) {
		return this.children.get(id)?.parent === parent;
	}
	setParentMessagePath(id: string, path: string | undefined) {
		const row = this.children.get(id)?.row;
		if (!row || row.parentMessagePath === path) return;
		row.parentMessagePath = path;
		this.persist();
	}

	recordNativeText(
		session: string,
		part: string,
		role: "user" | "assistant",
		text: string,
		at?: number,
	) {
		const child = this.children.get(session);
		if (!child || !text) return;
		const base = { id: `acp:native:${hash(part)}`, ts: at ?? Date.now() };
		const pushed = role === "user" ? parsePush(text) : null;
		this.recordChild(
			child,
			pushed ? pushEvent(base, pushed) : { ...base, role, kind: "text", text },
			at,
		);
	}

	recordDelivery(
		id: string,
		messageId: string,
		text: string,
		content: ContentBlock[],
	) {
		const child = this.children.get(id);
		if (!child) return;
		const base = { id: `acp:delivery:${messageId}`, ts: Date.now() };
		const frame = parsePush(text);
		const ev: ChildEvent =
			frame?.messageId === messageId
				? pushEvent(base, frame)
				: { ...base, role: "user", kind: "text", text };
		const media = content.flatMap((b) =>
			b.type === "image" ? (child.media.save(b) ?? []) : [],
		);
		this.recordChild(child, {
			...ev,
			...(media.length && { acpImages: media }),
		});
		child.lastChunk = undefined;
	}

	setPromptable(id: string, steer = false) {
		const child = this.children.get(id);
		if (!child || child.row.acpPrompt) return;
		child.row.acpPrompt = true;
		child.row.acpSteer = steer;
		child.row.acpCommands = !!child.commands?.length;
		this.persist();
	}

	permissionInput(session: string, callId: string) {
		const c = this.children.get(session);
		return c?.tools.permissionInput(callId, c.permissionScope);
	}

	commands(id: string): CommandEntry[] {
		const c = this.children.get(id);
		return c?.row.acpPrompt ? (c.commands ?? []) : [];
	}

	cancel(id: string, send: () => Promise<void>) {
		const c = this.children.get(id);
		if (!c?.canCancel || c.row.state !== "running")
			return "not-running" as const;
		c.stop ??= new AcpTurnStop();
		return c.stop.send(send);
	}

	finishPrompt(id: string, reason?: unknown) {
		const c = this.children.get(id);
		c?.stop?.ended(reason);
		if (c) delete c.stop;
	}

	update(
		session: string,
		update: SessionUpdate,
		recordRoot: (event: ChildEvent) => void = () => {},
		native?: { at?: number; include?: (id: string) => boolean },
	): boolean {
		const child = this.children.get(session);
		if (session !== this.root && !child) return false;
		if (this.harness === "mistral-vibe") {
			const spawned = vibeSpawnId(update);
			if (spawned && update.sessionUpdate === "tool_call_update") {
				const name = update.title?.replace(/^Starting /, "").trim();
				this.announce(session, {
					sessionId: spawned,
					...(name && { title: name }),
				});
				const known = this.children.get(spawned);
				if (known?.parent === session) {
					known.row.callId = update.toolCallId;
					this.persist();
				}
			}
		}
		if (child && update.sessionUpdate === "available_commands_update") {
			child.commands = acpCommandEntries(update.availableCommands);
			const available = !!child.row.acpPrompt && child.commands.length > 0;
			const revision = hash(JSON.stringify(child.commands)).slice(0, 16);
			if (
				available !== !!child.row.acpCommands ||
				revision !== child.row.controlsRevision
			) {
				child.row.controlsRevision = revision;
				child.row.acpCommands = available;
				this.persist();
			}
			return true;
		}
		if (update.sessionUpdate === "subagent_update") {
			const discovered = this.announce(session, update);
			if (discovered && this.harness === "codex") {
				const ev: ChildEvent = {
					id: `acp:child-session:${discovered}`,
					role: "system",
					kind: "system",
					subtype: "task",
					text: "Subagent conversation",
					relatedChildKey: discovered,
				};
				if (child) this.recordChild(child, ev);
				else recordRoot(ev);
			}
			return true;
		}
		if (
			update.sessionUpdate === "session_message" ||
			update.sessionUpdate === "session_message_chunk"
		) {
			this.sessionMessage(
				child?.messages ?? this.rootMessages,
				child?.media ?? this.rootMedia,
				session,
				update,
				child ? (ev) => this.recordChild(child, ev) : recordRoot,
			);
			return true;
		}
		if (!child) return false;
		const record = (ev: ChildEvent) => {
			if (native?.include?.(ev.id) !== false)
				this.recordChild(child, ev, native?.at);
		};
		if (isPlanUpdate(update)) {
			const ev = this.plans.apply(session, update);
			if (ev) {
				child.lastChunk = undefined;
				record(ev);
			}
			return true;
		}
		const t = update.sessionUpdate;
		if (t === "session_info_update" && update.title !== undefined) {
			child.row.conversationTitle =
				conversationTitle(update.title) || undefined;
			this.persist();
		} else if (t === "config_option_update") {
			const model = acpReportedModel(update.configOptions);
			if (child.row.model !== model) {
				child.row.model = model;
				this.persist();
			}
		} else if (t === "compaction_update" || t === "compaction_summary_chunk") {
			const ev = this.compactions.apply(session, update);
			if (ev) {
				child.lastChunk = undefined;
				record(ev);
			}
		} else if (
			t === "agent_message_chunk" ||
			t === "agent_thought_chunk" ||
			t === "user_message_chunk"
		) {
			const content = acpMessageChunk(update.content);
			if (!content) return true;
			const kind = t === "agent_thought_chunk" ? "thinking" : "text";
			const role = t === "user_message_chunk" ? "user" : "assistant";
			const att = child.media.save(update.content);
			const key = hash(JSON.stringify([role, kind, update.messageId ?? null]));
			const prev = child.lastChunk;
			const piece =
				prev?.key === key &&
				(!att ||
					((prev.attachments?.length ?? 0) < MAX_MEDIA &&
						prev.text.length + content.length <= MAX_TEXT))
					? prev
					: undefined;
			let id = piece?.id ?? randomUUID();
			let attachments = att
				? [...(piece?.attachments ?? []), att]
				: piece?.attachments;
			let text = (piece?.text ?? "") + content;
			const emit = (value: string) =>
				record({
					id: `acp:child:${id}`,
					role,
					kind,
					text: value,
					...(attachments?.length && { acpImages: attachments }),
				});
			while (text.length > MAX_TEXT) {
				const end = nextChunkEnd(text, 0, MAX_TEXT);
				emit(text.slice(0, end));
				text = text.slice(end);
				id = randomUUID();
				attachments = undefined;
			}
			child.lastChunk = { key, id, text, attachments };
			emit(text);
		} else if (t === "tool_call" || t === "tool_call_update") {
			if (t === "tool_call") child.lastChunk = undefined;
			for (const ev of child.tools.apply(
				update,
				this.harness,
				true,
				child.permissionScope,
				acpToolMedia(update, child.media),
			))
				record(ev);
		}
		return true;
	}

	markReplayPartial(session: string) {
		const child = this.children.get(session);
		if (child)
			this.recordChild(child, {
				id: `acp:partial-history:${child.row.key}`,
				role: "system",
				kind: "system",
				text: "Provider history is partial. Some entries exceeded Pulsar’s replay size limits.",
			});
	}

	private recordChild(child: Child, event: ChildEvent, at = Date.now()) {
		const path = logFile(this.harness, this.root, child.row.key);
		const line = `${JSON.stringify({ ...event, ts: at })}\n`;
		const bytes = Buffer.byteLength(line);
		if (this.queuedBytes + bytes > MAX_QUEUED_BYTES) {
			if (!this.overflowReported)
				console.error("ACP child transcript writes fell behind");
			this.overflowReported = true;
			return;
		}
		this.queuedBytes += bytes;
		this.write(async () => {
			try {
				await appendFile(path, line, { mode: 0o600 });
			} finally {
				this.queuedBytes -= bytes;
				if (this.queuedBytes === 0) this.overflowReported = false;
			}
		});
	}

	private write(action: () => Promise<void>) {
		this.writes = this.writes
			.then(action)
			.catch((err) =>
				console.error("ACP child records could not be written", err),
			);
	}

	async flush() {
		await this.writes;
	}

	private sessionMessage(
		messages: Map<string, Message>,
		media: AcpMediaWriter,
		session: string,
		update: Extract<
			SessionUpdate,
			{ sessionUpdate: "session_message" | "session_message_chunk" }
		>,
		record: (event: ChildEvent) => void,
	) {
		const id = `acp:child-message:${hash(update.messageId)}`;
		const known = messages.get(id);
		const state: Message = known ?? { text: "", attachments: [] };
		if (update.sessionUpdate === "session_message") {
			const sender =
				update.senderSessionId === undefined
					? state.sender
					: update.senderSessionId;
			const recipient =
				update.recipientSessionId === undefined
					? state.recipient
					: update.recipientSessionId;
			if (sender && recipient && session !== sender && session !== recipient)
				return;
			for (const peer of [sender, recipient])
				if (peer && peer !== this.root && !this.children.has(peer)) return;
			state.sender = sender;
			state.recipient = recipient;
			if (update.content !== undefined) {
				state.text = "";
				state.attachments = [];
				for (const b of update.content ?? []) {
					if (state.attachments.length < MAX_MEDIA) {
						const att = media.save(b);
						if (att) {
							state.attachments.push(att);
							continue;
						}
					}
					const content = acpContentText(b);
					if (content && state.text.length < MAX_TEXT)
						state.text += ((state.text ? "\n" : "") + content).slice(
							0,
							MAX_TEXT - state.text.length,
						);
					if (
						state.text.length >= MAX_TEXT &&
						state.attachments.length >= MAX_MEDIA
					)
						break;
				}
			}
		} else {
			const att =
				state.attachments.length < MAX_MEDIA
					? media.save(update.content)
					: null;
			if (att) state.attachments.push(att);
			else
				state.text = (state.text + acpMessageChunk(update.content)).slice(
					0,
					MAX_TEXT,
				);
		}
		messages.set(id, state);
		if (messages.size > MAX_MESSAGES)
			messages.delete(messages.keys().next().value!);
		if (!known && !state.text && !state.attachments.length) return;
		const { sender, recipient } = state;
		const peer =
			sender === session
				? recipient
				: recipient === session
					? sender
					: undefined;
		const child = peer ? this.children.get(peer) : undefined;
		const from =
			sender === this.root
				? this.children.get(session)?.parent === this.root
					? "Parent session"
					: "Root session"
				: sender
					? this.children.get(sender)?.row.name
					: undefined;
		record({
			id,
			role: "peer",
			kind: "peer",
			text: state.text.slice(0, MAX_TEXT),
			from,
			senderAddress: sender
				? (this.children.get(sender)?.row.key ?? sender)
				: undefined,
			...(child?.parent === session && { relatedChildKey: child.row.key }),
			...(state.attachments.length && { acpImages: state.attachments }),
		});
	}

	private announce(parent: string, update: SubagentUpdate) {
		const id = update.sessionId;
		if (!validId(id) || id === this.root || id === parent) return;
		let child = this.children.get(id);
		const discovered = !child;
		if (child && child.parent !== parent) return;
		const now = Date.now(),
			key = hash(id),
			parentKey = this.children.get(parent)?.row.key ?? null;
		const previous = this.history.get(key);
		if (previous && previous.parentKey !== parentKey) return;
		if (!child) {
			if (!previous && this.children.size + this.history.size >= MAX_CHILDREN)
				return;
			child = {
				parent,
				media: new AcpMediaWriter(logFile(this.harness, this.root, key)),
				row: previous ?? {
					key,
					name: "ACP child session",
					kind: "session",
					agentType: null,
					description: null,
					state: "unknown",
					startedAt: now,
					updatedAt: now,
					finishedAt: null,
					callId: null,
					parentKey,
					sessionId: id,
					cwd: null,
				},
				canCancel: false,
				tools: new AcpToolResults(MAX_TEXT, MAX_PENDING_TOOLS),
				permissionScope: Symbol(),
				messages: new Map(),
			};
			this.children.set(id, child);
			this.history.delete(key);
			this.write(() =>
				appendFile(logFile(this.harness, this.root, key), "", { mode: 0o600 }),
			);
		}
		const row = child.row;
		if (update.title !== undefined)
			row.name = conversationTitle(update.title) || "ACP child session";
		if (update.description !== undefined)
			row.description = update.description?.trim().slice(0, 800) || null;
		if (update.cwd !== undefined)
			row.cwd =
				update.cwd &&
				update.cwd.length <= 4096 &&
				isAbsolute(update.cwd) &&
				!/\p{Cc}/u.test(update.cwd)
					? update.cwd
					: null;
		if (update.capabilities !== undefined)
			child.canCancel = update.capabilities?.cancel != null;
		if (update.state !== undefined) {
			const s = update.state?.state;
			row.requiresAction = s === "requires_action";
			row.state =
				s === "running" || s === "requires_action"
					? "running"
					: s === "idle"
						? "idle"
						: "unknown";
			if (row.state !== "running") {
				child.permissionScope = Symbol();
				child.lastChunk = undefined;
				this.finishPrompt(
					id,
					s === "idle" ? (update.state?.stopReason ?? undefined) : undefined,
				);
			}
		}
		row.updatedAt = now;
		this.persist();
		return discovered ? key : undefined;
	}

	persist() {
		if (!this.observed || this.indexQueued) return;
		this.indexQueued = true;
		const file = indexFile(this.harness, this.root);
		this.write(async () => {
			this.indexQueued = false;
			const staged = `${file}.${process.pid}.tmp`;
			await writeFile(
				staged,
				JSON.stringify([
					...this.history.values(),
					...[...this.children.values()].map(({ row, canCancel }) => ({
						...row,
						acpCancel: canCancel,
					})),
				]),
				{ mode: 0o600 },
			);
			await rename(staged, file);
			this.onChange();
		});
	}
}
