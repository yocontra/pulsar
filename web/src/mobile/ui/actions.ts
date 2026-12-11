import { holdOverlayBack } from "../../lib/router.ts";
import { signal } from "../../lib/signals.ts";

export interface ActionButton {
	text: string;
	role?: "destructive" | "cancel";
	handler?: () => void;
	disabled?: boolean;
}

export interface ActionsOptions {
	header?: string;
	subHeader?: string;
	buttons: ActionButton[];
}

export interface ActionsRequest extends ActionsOptions {
	id: number;
	done: () => void;
}

export const actionsRequest = signal<ActionsRequest | null>(null);

let next = 0;

export function showActions(opts: ActionsOptions): Promise<void> {
	const previous = actionsRequest.peek();
	return new Promise((resolve) => {
		const id = ++next;
		const releaseBack = holdOverlayBack(() => actionsRequest.peek()?.done());
		actionsRequest.value = {
			...opts,
			id,
			done: () => {
				if (actionsRequest.peek()?.id === id) actionsRequest.value = null;
				releaseBack();
				resolve();
			},
		};
		previous?.done();
	});
}
