import { MessageSquareIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { post } from "../../api/client.ts";
import type { SessionChatMessage } from "../../api/types.ts";
import { observer, signal } from "../../base/signals.ts";
import { keyCombo } from "../../ds/ui/kbd.tsx";
import { apiErrorText } from "../../lib/api-error.ts";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import { toast } from "../../lib/toast.ts";

const TOGGLE_KEYS = keyCombo(["mod", "shift", "enter"]);

export type ComposerMode = "agent" | "chat";

/** Shared signal mapping each session agent ID to its composer mode. */
const chatModesByAgent = signal<Record<string, ComposerMode>>({});

export function getChatMode(agentId: string): ComposerMode {
	return chatModesByAgent.value[agentId] ?? "agent";
}

function peekChatMode(agentId: string): ComposerMode {
	return chatModesByAgent.peek()[agentId] ?? "agent";
}

export function toggleChatMode(agentId: string): ComposerMode {
	const cur = peekChatMode(agentId);
	const next: ComposerMode = cur === "chat" ? "agent" : "chat";
	chatModesByAgent.value = { ...chatModesByAgent.peek(), [agentId]: next };
	return next;
}

export async function sendSessionChat(
	agentId: string,
	body: string,
	opts?: { sharedId?: string; revision?: number },
): Promise<SessionChatMessage> {
	const trimmed = body.trim();
	if (!trimmed) throw new Error("chat message cannot be empty");
	if (opts?.sharedId && opts.revision !== undefined) {
		return post<SessionChatMessage>(
			`/shared/${encodeURIComponent(opts.sharedId)}/chat`,
			{ body: trimmed, revision: opts.revision },
		);
	}
	return post<SessionChatMessage>(
		`/agents/${encodeURIComponent(agentId)}/sharing/chat`,
		{ body: trimmed },
	);
}

export function ChatBadge() {
	return (
		<span
			data-testid="chat-mode-badge"
			className="inline-flex items-center gap-1 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold uppercase text-foreground"
		>
			<MessageSquareIcon aria-hidden="true" className="size-2.5" />
			Chat
		</span>
	);
}

function ChatModeToggleImpl({
	target,
	textarea,
	draft,
	intercept,
}: ComposerSlotProps) {
	const agent = target.kind === "agent" ? target.agent : null;
	const isShared = Boolean(
		agent &&
			!agent.archived &&
			agent.sharedRevision &&
			agent.sharedRevision > 0,
	);
	const mode: ComposerMode = agent ? getChatMode(agent.id) : "agent";
	const sending = useRef(false);

	useEffect(() => {
		if (!isShared || !agent) return;
		const field = textarea.current;
		if (!field) return;
		const agentId = agent.id;
		// Cmd/Ctrl+Shift+Enter toggles chat vs agent mode.
		const onKey = (e: KeyboardEvent) => {
			if (e.isComposing || e.key !== "Enter" || !e.shiftKey) return;
			if (!e.metaKey && !e.ctrlKey) return;
			e.preventDefault();
			e.stopPropagation();
			const next = toggleChatMode(agentId);
			void toast(
				next === "chat"
					? "Chat mode: messages go to humans only"
					: "Agent mode: messages go to the agent",
			);
		};
		// Each way to submit the composer comes here, so a message for people
		// never goes to the agent.
		const send = (text: string, accept: (revision: string) => void) => {
			if (peekChatMode(agentId) !== "chat") return false;
			if (draft.files.peek().length) {
				void toast(
					"Remove the attachments. The session chat takes text only.",
					{ tone: "error" },
				);
				return true;
			}
			if (sending.current) return true;
			sending.current = true;
			const { revision } = draft.checkpoint();
			void sendSessionChat(agentId, text)
				.then(() => {
					// Text typed since then stays.
					accept(revision);
					void toast("Sent to session chat", { tone: "success" });
				})
				.catch((err) => {
					void toast(apiErrorText(err, "send chat message"), {
						tone: "error",
					});
				})
				.finally(() => {
					sending.current = false;
				});
			return true;
		};
		intercept.current = send;
		field.addEventListener("keydown", onKey, true);
		return () => {
			if (intercept.current === send) intercept.current = null;
			field.removeEventListener("keydown", onKey, true);
		};
	}, [isShared, agent?.id, textarea, draft, intercept]);

	if (!isShared) return null;

	return (
		<button
			type="button"
			data-testid="chat-mode-toggle"
			aria-pressed={mode === "chat"}
			title={
				mode === "chat"
					? `Human-only Chat Mode (${TOGGLE_KEYS} to switch to Agent)`
					: `Switch to human-only Chat Mode (${TOGGLE_KEYS})`
			}
			className={`ds-btn is-sm h-7 gap-1 px-2 text-[11px]${mode === "chat" ? " is-active" : " is-ghost"}`}
			onClick={() => {
				if (!agent) return;
				const next = toggleChatMode(agent.id);
				void toast(
					next === "chat"
						? "Chat mode: human-only"
						: "Agent mode: sends to agent",
				);
			}}
		>
			<MessageSquareIcon aria-hidden="true" className="size-3" />
			<span>{mode === "chat" ? "Chat" : "Agent"}</span>
		</button>
	);
}

export const ChatModeToggle = observer(ChatModeToggleImpl);
export default ChatModeToggle;
