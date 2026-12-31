import { showActions } from "../lib/actions.ts";
import { copyText } from "../lib/clipboard.ts";
import { turnLink } from "../lib/hash.ts";
import { can } from "../lib/store.ts";
import { openHandoff } from "../session/handoff.ts";
import { messageAt } from "../session/message-action.ts";
import { useLongPress } from "./longpress.ts";

export function useMessageMenu(id: string, onCheckpoints?: () => void) {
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
	// The click that follows stays: a message has links and buttons.
	const { onClickCapture, onContextMenu, ...press } = useLongPress(
		(target) => void open(target),
		{ ms: 500, slop: 8, oneFinger: true },
	);
	return {
		...press,
		onContextMenu(e: React.MouseEvent) {
			if (e.target instanceof Element && e.target.closest("[data-msg-id]"))
				onContextMenu(e);
		},
	};
}
