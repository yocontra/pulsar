import { useEffect, useRef } from "react";
import { openHandoff } from "../features/handoff/model.ts";
import { showActions } from "../lib/actions.ts";
import { copyText } from "../lib/clipboard.ts";
import { turnLink } from "../lib/hash.ts";
import { can } from "../lib/store.ts";
import { messageAt } from "../session/message-action.ts";

export function useMessageMenu(id: string, onCheckpoints?: () => void) {
	const t = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(t.current), []);
	const at = useRef<{ x: number; y: number } | null>(null);
	const open = async (target: EventTarget | null) => {
		const match = messageAt(target);
		if (!match?.turn.isConnected) return;
		const { turn: el, message } = match;
		el.classList.add("p-pressed");
		await showActions({
			buttons: [
				...(message.kind === "assistant" && "speechSynthesis" in window
					? [
							{
								text: "Read this reply aloud",
								handler: () =>
									void import("../features/voice/speech.ts").then(
										({ speechPlayer }) => speechPlayer.speak(message.text),
									),
							},
						]
					: []),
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
							...(onCheckpoints && !id.includes("/sub:")
								? [
										{
											text: "Checkpoints",
											handler: () => onCheckpoints(),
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
	return handlers;
}
