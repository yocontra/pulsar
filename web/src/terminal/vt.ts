import type { AnsiSpan } from "../render/ansi.ts";

export interface VtSpan extends AnsiSpan {
	inverse?: boolean;
	cursor?: boolean;
	/** One character that takes two columns. */
	wide?: boolean;
}

export interface VtRenderedLine {
	/** Line number since the start. It stays when old lines leave the scrollback. */
	id: number;
	spans: VtSpan[];
	isCursorRow: boolean;
}

interface CellAttr {
	fg?: number;
	bg?: number;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
	inverse?: boolean;
}

interface Cell extends CellAttr {
	/** Empty in the second column of a wide character. */
	ch: string;
	wide?: boolean;
}

interface ScreenBuffer {
	grid: Cell[][];
	scrollback: Cell[][];
	/** Lines that already left the scrollback. */
	dropped: number;
	row: number;
	col: number;
	pendingWrap: boolean;
	savedRow: number;
	savedCol: number;
	savedAttr: CellAttr;
	scrollTop: number;
	scrollBottom: number;
}

const ESC = "\u001b";
const BEL = "\u0007";

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

/** Colors from 0 to 15 are palette classes. A larger number is RGB with this bit. */
const RGB = 0x1000000;

const byte = (n: number) => Math.max(0, Math.min(255, Math.round(n)));

const rgbColor = (r: number, g: number, b: number): number =>
	RGB | (byte(r) << 16) | (byte(g) << 8) | byte(b);

function color256(n: number): number {
	if (!Number.isFinite(n) || n < 0) return 7;
	if (n < 16) return n;
	if (n < 232) {
		const idx = n - 16;
		return rgbColor(
			CUBE_LEVELS[Math.floor(idx / 36) % 6]!,
			CUBE_LEVELS[Math.floor(idx / 6) % 6]!,
			CUBE_LEVELS[idx % 6]!,
		);
	}
	const gray = 8 + Math.min(23, n - 232) * 10;
	return rgbColor(gray, gray, gray);
}

// The colors that a program expects for 0 to 15 when it draws text on them.
const PALETTE = [
	"#15171c",
	"#c2453a",
	"#4fa35a",
	"#c79a2e",
	"#3f7fd6",
	"#a65bc0",
	"#3aa3b0",
	"#c9ccd3",
	"#6b6f78",
	"#ff8a80",
	"#8fdc97",
	"#f0cf6b",
	"#82b4ff",
	"#d9a2ee",
	"#7fdbe6",
	"#ffffff",
];

/** The colors of text on a colored background, such as a prompt segment. */
export function onBackground(s: VtSpan): { fg?: string; bg?: string } {
	const css = (c: number | undefined) =>
		c === undefined ? undefined : (cssColor(c) ?? PALETTE[c]);
	return s.bg === undefined && !(s.inverse && s.fg !== undefined)
		? { fg: cssColor(s.fg) }
		: { fg: css(s.fg), bg: css(s.bg) };
}

/** The CSS color of an RGB cell, or undefined for a palette color. */
export function cssColor(c: number | undefined): string | undefined {
	return c !== undefined && c >= RGB
		? `#${(c - RGB).toString(16).padStart(6, "0")}`
		: undefined;
}

const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff]$/u;
// The East Asian Wide and Fullwidth blocks, and emoji that show as pictures.
const WIDE =
	/^[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f265}\u{20000}-\u{3fffd}\p{Emoji_Presentation}]$/u;
const FLAG_LETTER = /^[\u{1f1e6}-\u{1f1ff}]$/u;
/** The most marks that join one character. */
const MAX_CLUSTER = 32;

/** The columns that a character takes, as the wcwidth function counts them. */
function charWidth(ch: string): 0 | 1 | 2 {
	if (ch < "\u0300" || ch === "\u00ad") return 1;
	if (ZERO_WIDTH.test(ch)) return 0;
	return WIDE.test(ch) && !FLAG_LETTER.test(ch) ? 2 : 1;
}

/** Clears each half of a wide character that lost its other half. */
function mendWide(row: Cell[]): void {
	for (let c = 0; c < row.length; c++) {
		const cell = row[c]!;
		if (cell.wide ? row[c + 1]?.ch !== "" : cell.ch === "" && !row[c - 1]?.wide)
			row[c] = { ...cell, ch: " ", wide: undefined };
	}
}

const blankCell = (bg?: number): Cell =>
	bg === undefined ? { ch: " " } : { ch: " ", bg };

const makeRow = (cols: number, bg?: number): Cell[] =>
	Array.from({ length: cols }, () => blankCell(bg));

const makeGrid = (cols: number, rows: number, bg?: number): Cell[][] =>
	Array.from({ length: rows }, () => makeRow(cols, bg));

function createBuffer(cols: number, rows: number): ScreenBuffer {
	return {
		grid: makeGrid(cols, rows),
		scrollback: [],
		dropped: 0,
		row: 0,
		col: 0,
		pendingWrap: false,
		savedRow: 0,
		savedCol: 0,
		savedAttr: {},
		scrollTop: 0,
		scrollBottom: rows - 1,
	};
}

function cloneCell(c: Cell): Cell {
	return { ...c };
}

function sameAttr(a: CellAttr, b: CellAttr): boolean {
	return (
		a.fg === b.fg &&
		a.bg === b.bg &&
		Boolean(a.bold) === Boolean(b.bold) &&
		Boolean(a.dim) === Boolean(b.dim) &&
		Boolean(a.italic) === Boolean(b.italic) &&
		Boolean(a.underline) === Boolean(b.underline) &&
		Boolean(a.inverse) === Boolean(b.inverse)
	);
}

function isBlankDefault(c: Cell): boolean {
	return (
		c.ch === " " &&
		c.fg === undefined &&
		c.bg === undefined &&
		!c.bold &&
		!c.dim &&
		!c.italic &&
		!c.underline &&
		!c.inverse
	);
}

function trimmedRowLength(row: Cell[]): number {
	let len = row.length;
	while (len > 0 && isBlankDefault(row[len - 1]!)) len--;
	return len;
}

function resizeGrid(
	grid: Cell[][],
	nextCols: number,
	nextRows: number,
	startRow: number,
): Cell[][] {
	const out: Cell[][] = [];
	for (let r = 0; r < nextRows; r++) {
		const src = grid[startRow + r];
		const row = makeRow(nextCols);
		if (src) {
			const limit = Math.min(src.length, nextCols);
			for (let c = 0; c < limit; c++) row[c] = cloneCell(src[c]!);
			mendWide(row);
		}
		out.push(row);
	}
	return out;
}

/**
 * Zero-dependency, CSP-clean VT100/ANSI terminal emulator.
 * Maps colors and text attributes exclusively to CSS class tokens.
 */
export class VtScreen {
	private _cols: number;
	private _rows: number;
	private maxScrollback: number;
	private onReply?: (seq: string) => void;
	private mainBuf: ScreenBuffer;
	private altBuf: ScreenBuffer;
	private active: ScreenBuffer;
	private attr: CellAttr = {};
	private pending = "";
	/** Inside a control string that is too long to keep, up to its end. */
	private skipping: "osc" | "other" | null = null;
	/** The character that REP repeats. A control sequence clears it. */
	private lastGlyph = "";
	/** Rows do not change after they enter the scrollback. */
	private scrollbackSpans = new WeakMap<Cell[], VtSpan[]>();

	cursorVisible = true;
	bracketedPaste = false;
	appCursor = false;
	inAltScreen = false;
	title = "";

	constructor(
		cols = 80,
		rows = 24,
		opts?: { maxScrollback?: number; onReply?: (seq: string) => void },
	) {
		this._cols = Math.max(20, Math.floor(cols));
		this._rows = Math.max(5, Math.floor(rows));
		this.maxScrollback = opts?.maxScrollback ?? 2000;
		this.onReply = opts?.onReply;
		this.mainBuf = createBuffer(this._cols, this._rows);
		this.altBuf = createBuffer(this._cols, this._rows);
		this.active = this.mainBuf;
	}

	get cols(): number {
		return this._cols;
	}

	get rows(): number {
		return this._rows;
	}

	get cursorRow(): number {
		return this.active.row;
	}

	get cursorCol(): number {
		return this.active.col;
	}

	setReplyHandler(fn: ((seq: string) => void) | undefined): void {
		this.onReply = fn;
	}

	reset(): void {
		this.mainBuf = createBuffer(this._cols, this._rows);
		this.altBuf = createBuffer(this._cols, this._rows);
		this.active = this.mainBuf;
		this.attr = {};
		this.pending = "";
		this.skipping = null;
		this.lastGlyph = "";
		this.cursorVisible = true;
		this.bracketedPaste = false;
		this.appCursor = false;
		this.inAltScreen = false;
		this.title = "";
	}

	clear(): void {
		const b = this.active;
		b.grid = makeGrid(this._cols, this._rows);
		b.scrollback = [];
		b.row = 0;
		b.col = 0;
		b.pendingWrap = false;
	}

	resize(cols: number, rows: number): boolean {
		const nextCols = Math.max(20, Math.floor(cols));
		const nextRows = Math.max(5, Math.floor(rows));
		if (nextCols === this._cols && nextRows === this._rows) return false;
		for (const buf of [this.mainBuf, this.altBuf]) {
			const startRow =
				buf.grid.length > nextRows
					? Math.max(
							0,
							Math.min(buf.grid.length - nextRows, buf.row - nextRows + 1),
						)
					: 0;
			if (startRow > 0 && buf === this.mainBuf) {
				for (let r = 0; r < startRow; r++) {
					buf.scrollback.push(buf.grid[r]!);
				}
				if (buf.scrollback.length > this.maxScrollback) {
					buf.dropped += buf.scrollback.splice(
						0,
						buf.scrollback.length - this.maxScrollback,
					).length;
				}
			}
			buf.grid = resizeGrid(buf.grid, nextCols, nextRows, startRow);
			buf.row = Math.max(0, Math.min(nextRows - 1, buf.row - startRow));
			buf.col = Math.max(0, Math.min(nextCols - 1, buf.col));
			buf.savedRow = Math.max(
				0,
				Math.min(nextRows - 1, buf.savedRow - startRow),
			);
			buf.savedCol = Math.max(0, Math.min(nextCols - 1, buf.savedCol));
			buf.pendingWrap = false;
			buf.scrollBottom = nextRows - 1;
			buf.scrollTop = Math.min(buf.scrollTop, buf.scrollBottom);
		}
		this._cols = nextCols;
		this._rows = nextRows;
		return true;
	}

	write(chunk: string): void {
		if (!chunk) return;
		const input = this.pending + chunk;
		this.pending = "";

		for (let i = 0; i < input.length; ) {
			if (this.skipping) {
				i = this.skipString(input, i);
				continue;
			}
			const code = input.charCodeAt(i);
			const ch = input[i]!;

			if (ch === ESC) {
				const consumed = this.consumeEscape(input, i);
				if (consumed === -1) {
					this.pending = input.slice(i);
					break;
				}
				i += consumed;
				continue;
			}

			if (code < 0x20 || code === 0x7f) {
				i++;
				this.lastGlyph = "";
				if (ch === "\r") {
					this.active.col = 0;
					this.active.pendingWrap = false;
				} else if (ch === "\n" || ch === "\v" || ch === "\f") {
					this.lineFeed();
				} else if (ch === "\b") {
					this.active.col = Math.max(0, this.active.col - 1);
					this.active.pendingWrap = false;
				} else if (ch === "\t") {
					const nextTab = (Math.floor(this.active.col / 8) + 1) * 8;
					this.active.col = Math.min(this._cols - 1, nextTab);
					this.active.pendingWrap = false;
				}
				continue;
			}

			const cp = input.codePointAt(i) ?? code;
			const glyph = String.fromCodePoint(cp);
			i += glyph.length;
			this.putChar(glyph);
			this.lastGlyph = glyph;
		}
	}

	private skipString(input: string, start: number): number {
		for (let i = start; i < input.length; i++) {
			const ch = input[i];
			if (ch === ESC) {
				if (i === input.length - 1) {
					this.pending = ESC;
					return input.length;
				}
				this.skipping = null;
				return input[i + 1] === "\\" ? i + 2 : i;
			}
			if (
				ch === "\u0018" ||
				ch === "\u001a" ||
				(ch === BEL && this.skipping === "osc")
			) {
				this.skipping = null;
				return i + 1;
			}
		}
		return input.length;
	}

	private putChar(ch: string): void {
		const b = this.active;
		const width = charWidth(ch);
		if (width === 0) {
			const row = b.grid[b.row]!;
			let col = b.pendingWrap ? b.col : b.col - 1;
			if (row[col]?.ch === "") col--;
			const cell = row[col];
			if (cell && cell.ch.length < MAX_CLUSTER)
				row[col] = { ...cell, ch: cell.ch + ch };
			return;
		}
		if (width === 2 && b.col === this._cols - 1) b.pendingWrap = true;
		if (b.pendingWrap) {
			b.pendingWrap = false;
			b.col = 0;
			this.lineFeed();
		}
		const row = b.grid[b.row]!;
		const end = b.col + width - 1;
		const mend = row[b.col]!.ch === "" || row[end]!.wide;
		row[b.col] = { ch, ...this.attr };
		if (width === 2) {
			row[b.col]!.wide = true;
			row[end] = { ch: "", ...this.attr };
		}
		if (mend) mendWide(row);
		if (end >= this._cols - 1) {
			b.col = this._cols - 1;
			b.pendingWrap = true;
		} else {
			b.col = end + 1;
		}
	}

	private lineFeed(): void {
		const b = this.active;
		b.pendingWrap = false;
		if (b.row === b.scrollBottom) {
			this.scrollUp(1);
		} else if (b.row < this._rows - 1) {
			b.row++;
		}
	}

	private reverseIndex(): void {
		const b = this.active;
		b.pendingWrap = false;
		if (b.row === b.scrollTop) {
			this.scrollDown(1);
		} else if (b.row > 0) {
			b.row--;
		}
	}

	private scrollUp(
		count: number,
		top = this.active.scrollTop,
		bottom = this.active.scrollBottom,
	): void {
		const b = this.active;
		const n = Math.max(1, Math.min(count, bottom - top + 1));
		for (let s = 0; s < n; s++) {
			const removed = b.grid.splice(top, 1)[0];
			if (removed && !this.inAltScreen && top === 0) {
				b.scrollback.push(removed);
				if (b.scrollback.length > this.maxScrollback) {
					b.scrollback.shift();
					b.dropped++;
				}
			}
			b.grid.splice(bottom, 0, makeRow(this._cols, this.attr.bg));
		}
	}

	private scrollDown(
		count: number,
		top = this.active.scrollTop,
		bottom = this.active.scrollBottom,
	): void {
		const b = this.active;
		const n = Math.max(1, Math.min(count, bottom - top + 1));
		for (let s = 0; s < n; s++) {
			b.grid.splice(bottom, 1);
			b.grid.splice(top, 0, makeRow(this._cols, this.attr.bg));
		}
	}

	private saveCursor(): void {
		const b = this.active;
		b.savedRow = b.row;
		b.savedCol = b.col;
		b.savedAttr = { ...this.attr };
	}

	private restoreCursor(): void {
		const b = this.active;
		b.row = Math.max(0, Math.min(this._rows - 1, b.savedRow));
		b.col = Math.max(0, Math.min(this._cols - 1, b.savedCol));
		b.pendingWrap = false;
		this.attr = { ...b.savedAttr };
	}

	private consumeEscape(input: string, start: number): number {
		const restLen = input.length - start;
		if (restLen < 2) return -1;
		const next = input[start + 1]!;

		if (next !== "[") this.lastGlyph = "";
		if (next === "[") {
			// Scan CSI: ESC [ [prefix?] [params & intermediates] [final 0x40..0x7e]
			let idx = start + 2;
			while (idx < input.length) {
				const c = input.charCodeAt(idx);
				if (c >= 0x40 && c <= 0x7e) {
					const raw = input.slice(start + 2, idx);
					const final = input[idx]!;
					this.handleCsi(raw, final);
					return idx - start + 1;
				}
				// Bail cleanly on unexpected C0 (e.g., nested ESC) inside CSI.
				if (c < 0x20 || c > 0x7e) return idx - start;
				idx++;
			}
			return restLen < 64 ? -1 : 2;
		}

		if (next === "]") {
			// OSC: ESC ] ... (BEL | ESC \)
			let idx = start + 2;
			while (idx < input.length) {
				if (input[idx] === BEL) {
					this.handleOsc(input.slice(start + 2, idx));
					return idx - start + 1;
				}
				if (input[idx] === ESC && input[idx + 1] === "\\") {
					this.handleOsc(input.slice(start + 2, idx));
					return idx - start + 2;
				}
				idx++;
			}
			if (restLen < 512) return -1;
			this.skipping = "osc";
			return 2;
		}

		if (next === "P" || next === "_" || next === "^" || next === "X") {
			// DCS / APC / PM / SOS terminated by ST (ESC \)
			let idx = start + 2;
			while (idx < input.length) {
				if (input[idx] === ESC && input[idx + 1] === "\\") {
					return idx - start + 2;
				}
				idx++;
			}
			if (restLen < 512) return -1;
			this.skipping = "other";
			return 2;
		}

		if (next === "(" || next === ")" || next === "*" || next === "+") {
			if (restLen < 3) return -1;
			return 3;
		}

		switch (next) {
			case "7":
				this.saveCursor();
				break;
			case "8":
				this.restoreCursor();
				break;
			case "D":
				this.lineFeed();
				break;
			case "E":
				this.active.col = 0;
				this.lineFeed();
				break;
			case "M":
				this.reverseIndex();
				break;
			case "c":
				this.reset();
				break;
		}
		return 2;
	}

	private handleOsc(payload: string): void {
		const sep = payload.indexOf(";");
		if (sep === -1) return;
		const code = payload.slice(0, sep);
		if (code === "0" || code === "2") {
			this.title = payload.slice(sep + 1);
		}
	}

	private handleCsi(raw: string, final: string): void {
		const b = this.active;
		// An erased cell gets the current background, as terminfo "bce" says.
		const bg = this.attr.bg;
		const glyph = this.lastGlyph;
		this.lastGlyph = "";
		let prefix = "";
		let body = raw;
		if (/^[<=>?]/.test(body)) {
			prefix = body[0]!;
			body = body.slice(1);
		}
		// Strip trailing intermediate bytes (0x20..0x2f) such as space before final.
		const cleanParams = body.replace(/[ -/]+$/g, "");
		const numParams =
			cleanParams === ""
				? []
				: cleanParams.split(";").map((p) => {
						const main = p.split(":")[0] ?? "";
						return main === "" ? 0 : Number.parseInt(main, 10) || 0;
					});
		const p1 = (fallback = 1) => {
			const v = numParams[0];
			return v && v > 0 ? v : fallback;
		};
		const p2 = (fallback = 1) => {
			const v = numParams[1];
			return v && v > 0 ? v : fallback;
		};

		if (prefix === "?") {
			if (final === "h" || final === "l") {
				const enable = final === "h";
				for (const mode of numParams) {
					if (mode === 25) {
						this.cursorVisible = enable;
					} else if (mode === 1) {
						this.appCursor = enable;
					} else if (mode === 2004) {
						this.bracketedPaste = enable;
					} else if (mode === 1049 || mode === 1047 || mode === 47) {
						this.setAltScreen(enable, mode === 1049);
					}
				}
			}
			return;
		}
		if (prefix) return;

		switch (final) {
			case "A": {
				b.pendingWrap = false;
				const topLimit = b.row >= b.scrollTop ? b.scrollTop : 0;
				b.row = Math.max(topLimit, b.row - p1());
				break;
			}
			case "B": {
				b.pendingWrap = false;
				const bottomLimit =
					b.row <= b.scrollBottom ? b.scrollBottom : this._rows - 1;
				b.row = Math.min(bottomLimit, b.row + p1());
				break;
			}
			case "C":
				b.pendingWrap = false;
				b.col = Math.min(this._cols - 1, b.col + p1());
				break;
			case "D":
				b.pendingWrap = false;
				b.col = Math.max(0, b.col - p1());
				break;
			case "E":
				b.pendingWrap = false;
				b.row = Math.min(this._rows - 1, b.row + p1());
				b.col = 0;
				break;
			case "F":
				b.pendingWrap = false;
				b.row = Math.max(0, b.row - p1());
				b.col = 0;
				break;
			case "G":
			case "`":
				b.pendingWrap = false;
				b.col = Math.max(0, Math.min(this._cols - 1, p1() - 1));
				break;
			case "d":
				b.pendingWrap = false;
				b.row = Math.max(0, Math.min(this._rows - 1, p1() - 1));
				break;
			case "H":
			case "f":
				b.pendingWrap = false;
				b.row = Math.max(0, Math.min(this._rows - 1, p1() - 1));
				b.col = Math.max(0, Math.min(this._cols - 1, p2() - 1));
				break;
			case "b": {
				if (!glyph) break;
				const count = Math.min(p1(), this._cols * this._rows);
				for (let n = 0; n < count; n++) this.putChar(glyph);
				this.lastGlyph = glyph;
				break;
			}
			case "s":
				this.saveCursor();
				break;
			case "u":
				this.restoreCursor();
				break;
			case "J": {
				b.pendingWrap = false;
				const mode = numParams[0] ?? 0;
				if (mode === 0) {
					const cur = b.grid[b.row]!;
					for (let c = b.col; c < this._cols; c++) cur[c] = blankCell(bg);
					for (let r = b.row + 1; r < this._rows; r++)
						b.grid[r] = makeRow(this._cols, bg);
				} else if (mode === 1) {
					for (let r = 0; r < b.row; r++) b.grid[r] = makeRow(this._cols, bg);
					const cur = b.grid[b.row]!;
					for (let c = 0; c <= b.col && c < this._cols; c++)
						cur[c] = blankCell(bg);
				} else if (mode === 2 || mode === 3) {
					b.grid = makeGrid(this._cols, this._rows, bg);
					if (mode === 3) b.scrollback = [];
				}
				mendWide(b.grid[b.row]!);
				break;
			}
			case "K": {
				b.pendingWrap = false;
				const mode = numParams[0] ?? 0;
				const cur = b.grid[b.row]!;
				if (mode === 0) {
					for (let c = b.col; c < this._cols; c++) cur[c] = blankCell(bg);
				} else if (mode === 1) {
					for (let c = 0; c <= b.col && c < this._cols; c++)
						cur[c] = blankCell(bg);
				} else if (mode === 2) {
					b.grid[b.row] = makeRow(this._cols, bg);
				}
				mendWide(b.grid[b.row]!);
				break;
			}
			case "X": {
				const count = Math.min(p1(), this._cols - b.col);
				const cur = b.grid[b.row]!;
				for (let c = 0; c < count; c++) cur[b.col + c] = blankCell(bg);
				mendWide(b.grid[b.row]!);
				break;
			}
			case "P": {
				const count = Math.min(p1(), this._cols - b.col);
				const cur = b.grid[b.row]!;
				cur.splice(b.col, count);
				while (cur.length < this._cols) cur.push(blankCell(bg));
				mendWide(b.grid[b.row]!);
				break;
			}
			case "@": {
				const count = Math.min(p1(), this._cols - b.col);
				const cur = b.grid[b.row]!;
				const blanks = makeRow(count, bg);
				cur.splice(b.col, 0, ...blanks);
				cur.length = this._cols;
				mendWide(b.grid[b.row]!);
				break;
			}
			case "L":
				if (b.row >= b.scrollTop && b.row <= b.scrollBottom) {
					b.pendingWrap = false;
					this.scrollDown(p1(), b.row, b.scrollBottom);
				}
				break;
			case "M":
				if (b.row >= b.scrollTop && b.row <= b.scrollBottom) {
					b.pendingWrap = false;
					this.scrollUp(p1(), b.row, b.scrollBottom);
				}
				break;
			case "S":
				this.scrollUp(p1());
				break;
			case "T":
				this.scrollDown(p1());
				break;
			case "r": {
				const top = Math.max(1, Math.min(this._rows, p1(1)));
				const bottom = Math.max(1, Math.min(this._rows, p2(this._rows)));
				if (top < bottom) {
					b.scrollTop = top - 1;
					b.scrollBottom = bottom - 1;
				} else {
					b.scrollTop = 0;
					b.scrollBottom = this._rows - 1;
				}
				b.row = 0;
				b.col = 0;
				b.pendingWrap = false;
				break;
			}
			case "c":
				if (!numParams[0]) this.onReply?.(`${ESC}[?1;2c`);
				break;
			case "n": {
				const code = numParams[0] ?? 0;
				if (code === 6) {
					this.onReply?.(`${ESC}[${b.row + 1};${b.col + 1}R`);
				} else if (code === 5) {
					this.onReply?.(`${ESC}[0n`);
				}
				break;
			}
			case "m":
				this.applySgr(cleanParams);
				break;
		}
	}

	private setAltScreen(enable: boolean, saveRestore: boolean): void {
		if (enable === this.inAltScreen) {
			if (enable) {
				this.altBuf.grid = makeGrid(this._cols, this._rows);
				this.altBuf.row = 0;
				this.altBuf.col = 0;
				this.altBuf.pendingWrap = false;
			}
			return;
		}
		if (enable) {
			if (saveRestore) {
				this.mainBuf.savedRow = this.mainBuf.row;
				this.mainBuf.savedCol = this.mainBuf.col;
				this.mainBuf.savedAttr = { ...this.attr };
			}
			this.inAltScreen = true;
			this.altBuf = createBuffer(this._cols, this._rows);
			this.active = this.altBuf;
		} else {
			this.inAltScreen = false;
			this.active = this.mainBuf;
			if (saveRestore) {
				this.restoreCursor();
			}
			this.active.pendingWrap = false;
		}
	}

	private applySgr(cleanParams: string): void {
		if (!cleanParams) {
			this.attr = {};
			return;
		}
		const tokens = cleanParams.split(";");
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i]!;
			// Support colon-separated extended colors (e.g. 38:2::r:g:b or 38:5:n).
			if (tok.includes(":")) {
				const sub = tok.split(":").map((x) => (x === "" ? 0 : Number(x) || 0));
				const head = sub[0]!;
				if (head === 38 || head === 48) {
					const target = head === 38 ? "fg" : "bg";
					if (sub[1] === 5 && sub[2] !== undefined) {
						this.attr = { ...this.attr, [target]: color256(sub[2]) };
					} else if (sub[1] === 2) {
						// Handle both 38:2:r:g:b and 38:2:colorspace:r:g:b forms.
						const offset = sub.length >= 6 ? 3 : 2;
						const r = sub[offset] ?? 0;
						const g = sub[offset + 1] ?? 0;
						const bl = sub[offset + 2] ?? 0;
						this.attr = { ...this.attr, [target]: rgbColor(r, g, bl) };
					}
				} else if (head === 4) {
					this.attr = { ...this.attr, underline: sub[1] !== 0 };
				}
				continue;
			}
			const c = tok === "" ? 0 : Number(tok) || 0;
			if (c === 0) this.attr = {};
			else if (c === 1) this.attr = { ...this.attr, bold: true };
			else if (c === 2) this.attr = { ...this.attr, dim: true };
			else if (c === 3) this.attr = { ...this.attr, italic: true };
			else if (c === 4) this.attr = { ...this.attr, underline: true };
			else if (c === 7) this.attr = { ...this.attr, inverse: true };
			else if (c === 22) this.attr = { ...this.attr, bold: false, dim: false };
			else if (c === 23) this.attr = { ...this.attr, italic: false };
			else if (c === 24) this.attr = { ...this.attr, underline: false };
			else if (c === 27) this.attr = { ...this.attr, inverse: false };
			else if (c >= 30 && c <= 37) this.attr = { ...this.attr, fg: c - 30 };
			else if (c >= 90 && c <= 97) this.attr = { ...this.attr, fg: c - 90 + 8 };
			else if (c === 39) this.attr = { ...this.attr, fg: undefined };
			else if (c >= 40 && c <= 47) this.attr = { ...this.attr, bg: c - 40 };
			else if (c >= 100 && c <= 107)
				this.attr = { ...this.attr, bg: c - 100 + 8 };
			else if (c === 49) this.attr = { ...this.attr, bg: undefined };
			else if (c === 58) {
				// The underline color is not shown, but its numbers are not attributes.
				const mode = Number(tokens[i + 1]);
				i += mode === 5 ? 2 : mode === 2 ? 4 : 0;
			} else if (c === 38 || c === 48) {
				const target = c === 38 ? "fg" : "bg";
				const mode = Number(tokens[i + 1]);
				if (mode === 5) {
					const n = Number(tokens[i + 2]);
					if (Number.isFinite(n)) {
						this.attr = { ...this.attr, [target]: color256(n) };
					}
					i += 2;
				} else if (mode === 2) {
					const r = Number(tokens[i + 2]) || 0;
					const g = Number(tokens[i + 3]) || 0;
					const bl = Number(tokens[i + 4]) || 0;
					this.attr = { ...this.attr, [target]: rgbColor(r, g, bl) };
					i += 4;
				}
			}
		}
	}

	private activeLineLimit(): number {
		const b = this.active;
		if (this.inAltScreen) return this._rows;
		let lastNonEmpty = -1;
		for (let r = b.grid.length - 1; r >= 0; r--) {
			if (trimmedRowLength(b.grid[r]!) > 0) {
				lastNonEmpty = r;
				break;
			}
		}
		return Math.min(this._rows, Math.max(b.row, lastNonEmpty) + 1);
	}

	renderLines(showCursor: boolean): VtRenderedLine[] {
		const b = this.active;
		const limit = this.activeLineLimit();
		const drawCursor = showCursor && this.cursorVisible;
		const lines: VtRenderedLine[] = [];
		const add = (spans: VtSpan[], isCursorRow: boolean) =>
			lines.push({ id: b.dropped + lines.length, spans, isCursorRow });

		if (!this.inAltScreen) {
			for (const cells of b.scrollback) {
				let spans = this.scrollbackSpans.get(cells);
				if (!spans) {
					spans = this.rowSpans(cells, false, false);
					this.scrollbackSpans.set(cells, spans);
				}
				add(spans, false);
			}
		}
		for (let r = 0; r < limit; r++) {
			const isCursorRow = r === b.row;
			add(this.rowSpans(b.grid[r]!, isCursorRow, drawCursor), isCursorRow);
		}
		return lines;
	}

	private rowSpans(
		cells: Cell[],
		isCursorRow: boolean,
		drawCursor: boolean,
	): VtSpan[] {
		const b = this.active;
		const trimLen = trimmedRowLength(cells);
		const end =
			isCursorRow && drawCursor
				? Math.min(this._cols, Math.max(trimLen, b.col + 1))
				: trimLen;
		const spans: VtSpan[] = [];
		const cursorCol = cells[b.col]?.ch === "" ? b.col - 1 : b.col;
		for (let c = 0; c < end; c++) {
			const cell = cells[c] ?? blankCell();
			if (cell.ch === "") continue;
			const isCursor = isCursorRow && drawCursor && c === cursorCol;
			const prev = spans[spans.length - 1];
			if (
				!isCursor &&
				!cell.wide &&
				prev &&
				!prev.wide &&
				!prev.cursor &&
				sameAttr(prev, cell)
			) {
				prev.text += cell.ch;
			} else {
				const span: VtSpan = { text: cell.ch };
				if (cell.fg !== undefined) span.fg = cell.fg;
				if (cell.bg !== undefined) span.bg = cell.bg;
				if (cell.bold) span.bold = true;
				if (cell.dim) span.dim = true;
				if (cell.italic) span.italic = true;
				if (cell.underline) span.underline = true;
				if (cell.inverse) span.inverse = true;
				if (cell.wide) span.wide = true;
				if (isCursor) span.cursor = true;
				spans.push(span);
			}
		}
		return spans;
	}

	/** True when a program wrote something that the user can see. */
	hasText(): boolean {
		const b = this.active;
		return (
			b.scrollback.length > 0 || b.grid.some((row) => trimmedRowLength(row) > 0)
		);
	}

	plainText(): string {
		const b = this.active;
		const limit = this.activeLineLimit();
		const lines: string[] = [];
		if (!this.inAltScreen) {
			for (const sb of b.scrollback) {
				const len = trimmedRowLength(sb);
				let s = "";
				for (let c = 0; c < len; c++) s += sb[c]!.ch;
				lines.push(s.replace(/ +$/, ""));
			}
		}
		for (let r = 0; r < limit; r++) {
			const row = b.grid[r]!;
			const len = trimmedRowLength(row);
			let s = "";
			for (let c = 0; c < len; c++) s += row[c]!.ch;
			lines.push(s.replace(/ +$/, ""));
		}
		return lines.join("\n").trimEnd();
	}
}
