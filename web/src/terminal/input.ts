/**
 * The input for pasted text. In a bracketed paste, the text must not contain
 * the end marker: the shell would run the rest as typed commands.
 */
export function pasteBytes(text: string, bracketed: boolean): string {
	if (!bracketed) return text;
	const safe = text.replaceAll("\x1b", "").replaceAll("\x9b", "");
	return `\x1b[200~${safe}\x1b[201~`;
}

/** The daemon refuses one input that is longer (TerminalInputBody). */
const MAX_INPUT_BYTES = 16_384;

/** Splits input between characters into parts that the daemon accepts. */
export function inputChunks(data: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let bytes = 0;
	let at = 0;
	for (const ch of data) {
		const cp = ch.codePointAt(0)!;
		const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
		if (bytes + size > MAX_INPUT_BYTES) {
			parts.push(data.slice(start, at));
			start = at;
			bytes = 0;
		}
		bytes += size;
		at += ch.length;
	}
	parts.push(data.slice(start));
	return parts;
}

/**
 * The input for a character key with Alt. On a Mac, Option makes the character
 * itself, such as "@" and "[" on a German keyboard.
 */
export const altBytes = (key: string, mac: boolean): string =>
	mac ? key : `\x1b${key}`;

type Size = { cols: number; rows: number };

/** Tells the daemon the size of the screen after it stops changing. */
export function resizeSender(send: (size: Size) => void, delay = 100) {
	let last: Size | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const sync = ({ cols, rows }: Size) => {
		clearTimeout(timer);
		if (!last || (last.cols === cols && last.rows === rows)) return;
		timer = setTimeout(() => {
			last = { cols, rows };
			send(last);
		}, delay);
	};
	return {
		sync,
		/** The screen can change between the request and the open terminal. */
		opened(size: Size, now: Size) {
			last = size;
			sync(now);
		},
		stop() {
			clearTimeout(timer);
			last = null;
		},
	};
}
