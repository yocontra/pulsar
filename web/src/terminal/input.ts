/**
 * The input for pasted text. In a bracketed paste, the text must not contain
 * the end marker: the shell would run the rest as typed commands.
 */
export function pasteBytes(text: string, bracketed: boolean): string {
	if (!bracketed) return text;
	const safe = text.replaceAll("\x1b", "").replaceAll("\x9b", "");
	return `\x1b[200~${safe}\x1b[201~`;
}
