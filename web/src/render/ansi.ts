export interface AnsiSpan {
	text: string;
	fg?: number;
	bg?: number;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
}

const E = "\u001b";
const BEL = "\u0007";
const ANY_ESCAPE = new RegExp(
	`${E}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${E}]*(?:${BEL}|${E}\\\\)|[ -/]+[0-~]|[78=>@-Z\\\\-_])`,
	"g",
);
const SGR = new RegExp(`${E}\\[([0-9;:]*)m`, "g");

export function hasAnsi(text: string): boolean {
	return text.includes(E);
}

function settle(text: string): string {
	return text
		.split("\n")
		.map((line) => {
			const l = line.replace(/\r+$/, "");
			const i = l.lastIndexOf("\r") + 1;
			// A terminal keeps the style when it goes back to the line start.
			return (l.slice(0, i).match(SGR) ?? []).join("") + l.slice(i);
		})
		.join("\n");
}

export function stripAnsi(text: string): string {
	return settle(text.replace(ANY_ESCAPE, ""));
}

export function parseAnsi(input: string): AnsiSpan[] {
	const text = settle(input);
	const out: AnsiSpan[] = [];
	let style: Omit<AnsiSpan, "text"> = {};
	let last = 0;
	const push = (chunk: string) => {
		const clean = chunk.replace(ANY_ESCAPE, "");
		if (clean) out.push({ text: clean, ...style });
	};
	for (const m of text.matchAll(SGR)) {
		push(text.slice(last, m.index));
		last = (m.index ?? 0) + m[0].length;
		const tokens = (m[1] || "0").split(";");
		const codes = tokens.map(Number);
		for (let i = 0; i < codes.length; i++) {
			if (tokens[i]!.includes(":")) {
				const [head, mode, n] = tokens[i]!.split(":").map(Number);
				if (head === 4) style = { ...style, underline: mode !== 0 };
				else if ((head === 38 || head === 48) && mode === 5 && n! < 16)
					style = { ...style, [head === 38 ? "fg" : "bg"]: n };
				continue;
			}
			const c = codes[i]!;
			if (c === 0) style = {};
			else if (c === 1) style = { ...style, bold: true };
			else if (c === 2) style = { ...style, dim: true };
			else if (c === 3) style = { ...style, italic: true };
			else if (c === 4) style = { ...style, underline: true };
			else if (c === 22) style = { ...style, bold: false, dim: false };
			else if (c === 23) style = { ...style, italic: false };
			else if (c === 24) style = { ...style, underline: false };
			else if (c >= 30 && c <= 37) style = { ...style, fg: c - 30 };
			else if (c >= 90 && c <= 97) style = { ...style, fg: c - 90 + 8 };
			else if (c === 39) style = { ...style, fg: undefined };
			else if (c >= 40 && c <= 47) style = { ...style, bg: c - 40 };
			else if (c >= 100 && c <= 107) style = { ...style, bg: c - 100 + 8 };
			else if (c === 49) style = { ...style, bg: undefined };
			else if (c === 38 || c === 48) {
				const mode = codes[i + 1];
				const n = codes[i + 2];
				if (mode === 5 && n !== undefined && n < 16)
					style = { ...style, [c === 38 ? "fg" : "bg"]: n };
				i += mode === 5 ? 2 : mode === 2 ? 4 : 0;
			}
		}
	}
	push(text.slice(last));
	return out;
}

export function ansiClass(s: AnsiSpan): string {
	const c: string[] = [];
	if (s.fg !== undefined) c.push(`ansi-fg-${s.fg}`);
	if (s.bg !== undefined) c.push(`ansi-bg-${s.bg}`);
	if (s.bold) c.push("ansi-b");
	if (s.dim) c.push("ansi-d");
	if (s.italic) c.push("ansi-i");
	if (s.underline) c.push("ansi-u");
	return c.join(" ");
}
