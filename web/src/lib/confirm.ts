import { isPhoneShell } from "./platform.ts";
import { signal } from "./signals.ts";

export interface ConfirmOptions {
	/** Names the object: "Delete schedule “Nightly sync”?" */
	title: string;
	/** One sentence that says what happens. */
	body?: string;
	/** The action as a verb: "Delete schedule". */
	confirmLabel: string;
	cancelLabel?: string;
	/** Paints the confirm control red. */
	destructive?: boolean;
}

export interface ConfirmRequest extends ConfirmOptions {
	id: number;
	done: (ok: boolean) => void;
}

/** The open desktop confirm dialog. `ConfirmHost` renders it. */
export const confirmRequest = signal<ConfirmRequest | null>(null);

let next = 0;

/**
 * Asks before an action. Desktop: a dialog. Phone: an action sheet.
 * Resolves true only when the person chooses the confirm control.
 */
export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};
		if (isPhoneShell()) {
			// The sheet code comes with the phone shell, so the desktop does
			// not download it. If it cannot load, the answer is "no".
			void import("../mobile/ui/actions.ts")
				.then(({ showActions }) =>
					showActions({
						header: opts.title,
						subHeader: opts.body,
						buttons: [
							{
								text: opts.confirmLabel,
								...(opts.destructive ? { role: "destructive" as const } : {}),
								handler: () => finish(true),
							},
							{
								text: opts.cancelLabel ?? "Cancel",
								role: "cancel",
								handler: () => finish(false),
							},
						],
					}),
				)
				.then(
					() => finish(false),
					() => finish(false),
				);
			return;
		}
		const id = ++next;
		confirmRequest.peek()?.done(false);
		confirmRequest.value = {
			...opts,
			id,
			done: (ok) => {
				if (confirmRequest.peek()?.id === id) confirmRequest.value = null;
				finish(ok);
			},
		};
	});
}
