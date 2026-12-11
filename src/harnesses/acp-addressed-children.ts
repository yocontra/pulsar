import { randomUUID } from "node:crypto";
import type {
	ClientConnection,
	ContentBlock,
	McpServerStdio,
	SessionUpdate,
} from "@agentclientprotocol/sdk";
import { parsePush } from "../push-frame.ts";
import type { UploadedImage } from "../upload-images.ts";
import { hash } from "./acp-child-index.ts";
import type { AcpChildren } from "./acp-children.ts";
import { acpPrompt } from "./acp-prompt.ts";
import { normalizeAcpToolMedia } from "./acp-tool-media.ts";
import { OPENCODE_SESSION_ID } from "./opencode-ident.ts";

export const OPENCODE_CHILD_UPDATES = "opencode/child-session-updates";

type State = "running" | "idle";
type Child = {
	parent: string;
	resident?: boolean;
	state: State;
	attached?: Promise<boolean>;
	deliveries?: Set<string>;
	active?: { ack: () => void; text: string; frame: boolean };
};

export class AcpAddressedChildren {
	private readonly sessions = new Map<string, Child>();
	private readonly root: string;
	private readonly children: AcpChildren;
	private readonly connection: ClientConnection;
	private readonly cwd: string;
	private readonly servers: McpServerStdio[];
	private readonly steering: boolean;
	private readonly nativeTranscript: boolean;
	constructor(
		root: string,
		children: AcpChildren,
		connection: ClientConnection,
		cwd: string,
		servers: McpServerStdio[],
		steering = false,
		nativeTranscript = false,
	) {
		this.root = root;
		this.children = children;
		this.connection = connection;
		this.cwd = cwd;
		this.servers = servers;
		this.steering = steering;
		this.nativeTranscript = nativeTranscript;
	}
	private state(parent: string, id: string, state: State, title?: string) {
		this.children.update(
			parent,
			{
				sessionUpdate: "subagent_update",
				sessionId: id,
				state: { state },
				...(title && { title }),
				capabilities:
					this.sessions.get(id)?.active && !this.sessions.get(id)?.resident
						? { cancel: {} }
						: {},
			},
			() => {},
		);
	}
	registerResident(parent: string, id: string, title: string) {
		if (
			this.sessions.has(id) ||
			(parent !== this.root && !this.children.announced(parent))
		)
			return;
		this.state(parent, id, "idle", title);
		if (!this.children.ownedBy(id, parent)) return;
		this.sessions.set(id, {
			parent,
			state: "idle",
			attached: Promise.resolve(true),
			resident: true,
		});
		this.children.setPromptable(id);
	}
	observe(raw: unknown) {
		if (!raw || typeof raw !== "object") return;
		const p = raw as Record<string, unknown>,
			id = p.childSessionId,
			parent = p.parentSessionId;
		if (
			p.rootSessionId !== this.root ||
			typeof id !== "string" ||
			!OPENCODE_SESSION_ID.test(id) ||
			id === this.root ||
			id === parent ||
			typeof parent !== "string" ||
			(parent !== this.root && !this.children.announced(parent))
		)
			return;
		if (p.type === "status") {
			if (
				!["created", "running", "completed", "failed", "cancelled"].includes(
					String(p.status),
				)
			)
				return;
			const previous = this.sessions.get(id);
			if (previous && previous.parent !== parent) return;
			const state =
				p.status === "created" || p.status === "running" ? "running" : "idle";
			this.state(
				parent,
				id,
				previous?.active ? "running" : state,
				typeof p.title === "string" ? p.title : undefined,
			);
			if (!this.children.ownedBy(id, parent)) return;
			const child: Child = previous ?? { parent, state };
			child.state = state;
			this.sessions.set(id, child);
			if (!child.attached && (!this.nativeTranscript || state === "idle")) {
				child.attached = this.connection.agent
					.request("session/resume", {
						sessionId: id,
						cwd: this.cwd,
						mcpServers: this.servers,
					})
					.then(
						() => {
							this.children.setPromptable(id, this.steering);
							return true;
						},
						() => {
							delete child.attached;
							return false;
						},
					);
			}
			return;
		}
		if (this.sessions.get(id)?.active) return;
		if (
			p.type !== "update" ||
			!this.children.ownedBy(id, parent) ||
			!p.update ||
			typeof p.update !== "object"
		)
			return;
		const update = p.update as SessionUpdate;
		if (
			[
				"agent_message_chunk",
				"agent_thought_chunk",
				"user_message_chunk",
				"tool_call",
				"tool_call_update",
				"plan",
				"plan_update",
				"plan_removed",
			].includes(update.sessionUpdate)
		)
			this.children.update(id, normalizeAcpToolMedia(update), () => {});
	}
	directUpdate(session: string, update: SessionUpdate) {
		const child = this.sessions.get(session);
		if (!child) return false;
		const active = child.active;
		if (
			active &&
			update.sessionUpdate === "user_message_chunk" &&
			update.content.type === "text" &&
			update.content.text === active.text
		) {
			active.ack();
			return true;
		}
		if (
			active &&
			!child.resident &&
			(update.sessionUpdate === "agent_message_chunk" ||
				update.sessionUpdate === "agent_thought_chunk" ||
				update.sessionUpdate === "tool_call")
		)
			active.ack();
		if (
			(active && !this.nativeTranscript) ||
			update.sessionUpdate === "available_commands_update" ||
			update.sessionUpdate === "config_option_update" ||
			update.sessionUpdate === "session_info_update"
		)
			this.children.update(session, update, () => {});
		return true;
	}
	deliveryEcho(id: string, text: string) {
		const child = this.sessions.get(id);
		if (child?.active?.frame && child.active.text === text) child.active.ack();
		return child?.deliveries?.has(hash(text)) === true;
	}
	async command(id: string, line?: string) {
		const child = this.sessions.get(id);
		if (!child || !(await child.attached))
			return {
				result: "unsupported",
				detail: "The child session is unavailable.",
			};
		const commands = this.children.commands(id);
		const idle = child.state === "idle" && !child.active;
		if (line === undefined)
			return {
				result: "ok",
				commands,
				runnable: idle && commands.length > 0,
				...(!idle && {
					detail: "Wait for the child to finish its current turn.",
				}),
			};
		const name = /^\/([A-Za-z0-9][A-Za-z0-9:_.-]{0,127})(?:\s|$)/.exec(
			line,
		)?.[1];
		if (
			!name ||
			line.length > 4000 ||
			/\p{Cc}/u.test(line) ||
			!commands.some((c) => c.name === name)
		)
			return {
				result: "unsupported",
				detail: "The child did not advertise this command.",
			};
		if (!idle)
			return {
				result: "busy",
				detail: "Wait for the child to finish its current turn.",
			};
		return new Promise<Record<string, unknown>>((resolve) => {
			void this.prompt(
				id,
				randomUUID(),
				line,
				undefined,
				(ok, uncertain, busy) =>
					resolve(
						ok
							? { result: "ok" }
							: {
									result: busy ? "busy" : "failed",
									detail: uncertain
										? "The child did not confirm the command."
										: "The child did not accept the command.",
								},
					),
				undefined,
				{ command: name },
			);
		});
	}

	async prompt(
		id: string,
		messageId: string,
		text: string,
		images: UploadedImage[] | undefined,
		receipt: (ok: boolean, uncertain?: boolean, busy?: boolean) => void,
		started?: () => void,
		options?: { command?: string; urgent?: boolean },
	) {
		const child = this.sessions.get(id);
		if (!child || !(await child.attached)) {
			receipt(false);
			return;
		}
		let content: ContentBlock[];
		try {
			content = await acpPrompt(text, images);
		} catch {
			receipt(false);
			return;
		}
		const command = options?.command;
		if (
			command &&
			!this.children.commands(id).some((entry) => entry.name === command)
		) {
			receipt(false);
			return;
		}
		if (child.state !== "idle" || child.active) {
			if (!options?.urgent || !this.steering) {
				receipt(false, false, true);
				return;
			}
			try {
				const pending = this.connection.agent.request<{
					outcome?: string;
					reason?: string;
				}>(
					"_session/steering",
					{
						sessionId: id,
						prompt: content,
						_meta: { steering: { idleBehavior: "promptRequired" } },
					},
					{
						cancellationSignal: AbortSignal.timeout(30_000),
						stopWaitingOnCancel: true,
					},
				);
				started?.();
				const result = await pending;
				if (result.outcome === "injected") {
					this.children.recordDelivery(id, messageId, text, content);
					receipt(true);
					return;
				}
				if (
					result.outcome !== "promptRequired" ||
					result.reason !== "noRunningTurn"
				) {
					receipt(false, true);
					return;
				}
			} catch {
				receipt(false, true);
				return;
			}
			if (child.active || child.state !== "idle") {
				receipt(false, false, true);
				return;
			}
		}
		const frame =
			this.nativeTranscript && parsePush(text)?.messageId === messageId;

		let acknowledged = false;
		const ack = () => {
			if (!acknowledged) {
				acknowledged = true;
				if (frame) {
					child.deliveries ??= new Set();
					child.deliveries.add(hash(text));
					if (child.deliveries.size > 64)
						child.deliveries.delete(child.deliveries.values().next().value!);
				}
				if (!this.nativeTranscript || frame)
					this.children.recordDelivery(id, messageId, text, content);
				receipt(true);
			}
		};
		child.active = { ack, text, frame };
		this.state(child.parent, id, "running");
		try {
			const pending = this.connection.agent.request("session/prompt", {
				sessionId: id,
				prompt: content,
			});
			started?.();
			const response = await pending;
			this.children.finishPrompt(id, response.stopReason);
			if (response.stopReason && response.stopReason !== "cancelled") ack();
			else if (!acknowledged) receipt(false, true);
		} catch (error) {
			const e = error as { code?: number; data?: unknown } | null;
			const busy =
				child.resident &&
				e?.code === -32603 &&
				e.data ===
					"Error getting agent reply: session already has an active turn";
			if (!acknowledged) receipt(false, !busy, !!busy);
		} finally {
			this.children.finishPrompt(id);
			delete child.active;
			this.state(child.parent, id, child.state);
		}
	}
}
