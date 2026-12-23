import type { ReactNode } from "react";
import type { toast as SonnerToast } from "sonner";
import { signal } from "../base/signals.ts";

type ToastTone = "info" | "success" | "warning" | "error";

interface ToastAction {
	label: string;
	onClick: () => void;
}

interface ToastOptions {
	description?: string;
	tone?: ToastTone;
	action?: ToastAction;
	duration?: number;
	id?: string;
	icon?: ReactNode;
}

export type ToastId = string | number;

type Sonner = typeof SonnerToast;

export const toasterWanted = signal(false);

let resolveSonner!: (s: Sonner) => void;
const sonner = new Promise<Sonner>((r) => {
	resolveSonner = r;
});

export function toasterReady(s: Sonner) {
	resolveSonner(s);
}

export async function toast(
	message: string,
	opts: ToastOptions = {},
): Promise<ToastId> {
	toasterWanted.value = true;
	const t = await sonner;
	const o = {
		...(opts.description ? { description: opts.description } : {}),
		...(opts.duration !== undefined ? { duration: opts.duration } : {}),
		...(opts.id !== undefined ? { id: opts.id } : {}),
		...(opts.icon !== undefined ? { icon: opts.icon } : {}),
		...(opts.action
			? {
					action: {
						label: opts.action.label,
						onClick: () => opts.action?.onClick(),
					},
				}
			: {}),
	};
	switch (opts.tone) {
		case "success":
			return t.success(message, o);
		case "warning":
			return t.warning(message, o);
		case "error":
			return t.error(message, o);
		case "info":
			return t.info(message, o);
		default:
			return t(message, o);
	}
}

export async function dismissToast(id?: ToastId) {
	if (!toasterWanted.value) return;
	(await sonner).dismiss(id);
}

/**
 * A toast with an Undo action, for bulk or low-risk changes that do not need
 * a confirm. Do the action first, then show this; `undo` puts it back.
 */
export function undoToast(
	message: string,
	undo: () => void,
	opts: Omit<ToastOptions, "action"> = {},
): Promise<ToastId> {
	return toast(message, {
		duration: 8000,
		...opts,
		action: { label: "Undo", onClick: undo },
	});
}
