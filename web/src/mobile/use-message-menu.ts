import { useCallback, useEffect, useRef } from "react";
import { openHandoff } from "../features/handoff/model.ts";
import { copyText } from "../lib/clipboard.ts";
import { turnLink } from "../lib/hash.ts";
import { can } from "../lib/store.ts";
import type { MessageAction } from "../session/Transcript.tsx";
import { showActions } from "./ui/actions.ts";

/**
 * Long-press a message for its actions, as in Messages (no copy row under
 * every turn). Transcript reports each turn's text through
 * `messageActions`; the menu finds the pressed turn by its `data-msg-id`.
 */
export function useMessageMenu(id: string) {
	const messages = useRef(new Map<string, MessageAction>());
	const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(t.current), []);
	const at = useRef<{ x: number; y: number } | null>(null);
	const messageActions = useCallback((m: MessageAction) => {
		messages.current.set(m.id, m);
		return null;
	}, []);
	const open = async (target: EventTarget | null) => {
		const el =
			target instanceof Element
				? target.closest<HTMLElement>("[data-msg-id]")
				: null;
		const message = el
			? messages.current.get(el.dataset.msgId ?? "")
			: undefined;
		if (!el || !message) return;
		el.classList.add("p-pressed");
		await showActions({
			buttons: [
				{ text: "Copy", handler: () => void copyText(message.text, "Copied") },
				...(!message.eventId.startsWith("local:")
					? [
							{
								text: "Copy Message Link",
								handler: () =>
									void copyText(turnLink(id, message.eventId), "Copied"),
							},
							...(can("send") && !id.includes("/sub:")
								? [
										{
											text: "Hand off this turn",
											handler: () => openHandoff(id, message.eventId),
										},
									]
								: []),
						]
					: []),
				{ text: "Cancel", role: "cancel" },
			],
		});
		el.classList.remove("p-pressed");
	};
	const cancel = () => {
		clearTimeout(t.current);
		at.current = null;
	};
	const handlers = {
		onTouchStart(e: React.TouchEvent) {
			const p = e.touches[0];
			if (!p || e.touches.length > 1) return;
			const target = e.target;
			at.current = { x: p.clientX, y: p.clientY };
			clearTimeout(t.current);
			t.current = setTimeout(() => void open(target), 500);
		},
		onTouchMove(e: React.TouchEvent) {
			const p = e.touches[0];
			const a = at.current;
			if (
				p &&
				a &&
				(Math.abs(p.clientX - a.x) > 8 || Math.abs(p.clientY - a.y) > 8)
			)
				cancel();
		},
		onTouchEnd: cancel,
		onTouchCancel: cancel,
		onContextMenu(e: React.MouseEvent) {
			const target = e.target;
			if (target instanceof Element && target.closest("[data-msg-id]")) {
				e.preventDefault();
				cancel();
				void open(target);
			}
		},
	};
	return { handlers, messageActions };
}
