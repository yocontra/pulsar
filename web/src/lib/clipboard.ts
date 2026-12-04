import { showToast } from "./store.ts";

/** A copy button can show its own success state. Menus pass a toast message. */
export async function copyText(
	text: string,
	success?: string,
): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		showToast("Couldn't copy to the clipboard.", "warn");
		return false;
	}
	if (success) showToast(success);
	return true;
}
