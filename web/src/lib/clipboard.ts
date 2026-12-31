import { showToast } from "./store.ts";

export async function copyText(
	text: string,
	success?: string,
	failure = "Couldn't copy to the clipboard.",
): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		showToast(failure, "warn");
		return false;
	}
	if (success) showToast(success);
	return true;
}
