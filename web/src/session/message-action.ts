export interface MessageAction {
	id: string;
	eventId: string;
	kind: "assistant" | "user" | "peer";
	text: string;
}

const turns = new WeakMap<Element, MessageAction>();

export function bindMessage(message: MessageAction) {
	return (element: HTMLElement | null) => {
		if (!element || !message.text) return;
		turns.set(element, message);
		return () => {
			turns.delete(element);
		};
	};
}

export function messageAt(target: EventTarget | null) {
	if (!(target instanceof Element)) return null;
	const turn = target.closest<HTMLElement>("[data-msg-id]");
	const message = turn && turns.get(turn);
	return turn && message ? { turn, message } : null;
}
