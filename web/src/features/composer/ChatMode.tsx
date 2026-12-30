import { MessageSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { post } from "../../api/client.ts";
import type { SessionChatMessage } from "../../api/types.ts";
import { observer, signal } from "../../base/signals.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import { toast } from "../../lib/toast.ts";

export type ComposerMode = "agent" | "chat";

/** Shared signal controlling whether a shared session composer sends to agent or human-only chat. */
export const chatMode = signal<ComposerMode>("agent");

export function toggleChatMode(): ComposerMode {
	const next: ComposerMode = chatMode.peek() === "chat" ? "agent" : "chat";
	chatMode.value = next;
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

function ChatModeToggleImpl({ target, textarea, draft }: ComposerSlotProps) {
	const agent = target.kind === "agent" ? target.agent : null;
	const isShared = Boolean(
		agent &&
			!agent.archived &&
			agent.sharedRevision &&
			agent.sharedRevision > 0,
	);
	const mode = chatMode.value;
	const [sending, setSending] = useState(false);

	useEffect(() => {
		if (!isShared) return;
		const field = textarea.current;
		if (!field) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.isComposing || e.key !== "Enter") return;
			const hasMod = e.metaKey || e.ctrlKey;
			if (!hasMod) return;
			// Cmd/Ctrl+Shift+Enter toggles chat vs agent mode.
			if (e.shiftKey) {
				e.preventDefault();
				e.stopPropagation();
				const next = toggleChatMode();
				void toast(
					next === "chat"
						? "Chat mode: messages go to humans only"
						: "Agent mode: messages go to the agent",
				);
				return;
			}
			// Cmd/Ctrl+Enter while in chat mode sends a human-only chat message.
			if (chatMode.peek() === "chat" && agent) {
				const text = field.value.trim();
				if (!text) return;
				e.preventDefault();
				e.stopPropagation();
				if (sending) return;
				setSending(true);
				void sendSessionChat(agent.id, text)
					.then(() => {
						draft.text = "";
						draft.clear();
						field.value = "";
						field.dispatchEvent(new Event("input", { bubbles: true }));
						void toast("Sent to session chat", { tone: "success" });
					})
					.catch((err) => {
						void toast(apiErrorText(err, "send chat message"), {
							tone: "error",
						});
					})
					.finally(() => setSending(false));
			}
		};
		field.addEventListener("keydown", onKey, true);
		return () => field.removeEventListener("keydown", onKey, true);
	}, [isShared, agent?.id, textarea, draft, sending]);

	if (!isShared) return null;

	return (
		<button
			type="button"
			data-testid="chat-mode-toggle"
			aria-pressed={mode === "chat"}
			title={
				mode === "chat"
					? "Human-only Chat Mode (⌘⇧Enter to switch to Agent, ⌘Enter to send chat)"
					: "Switch to human-only Chat Mode (⌘⇧Enter)"
			}
			className={`ds-btn is-sm h-7 gap-1 px-2 text-[11px]${mode === "chat" ? " is-active" : " is-ghost"}`}
			onClick={() => {
				const next = toggleChatMode();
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
