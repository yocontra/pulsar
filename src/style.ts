import { stripVTControlCharacters, styleText } from "node:util";

type TextFormat = Parameters<typeof styleText>[0];

/** Minimal stream shape inspected for TTY support. */
export interface ColorStream {
	isTTY?: boolean;
}

/**
 * Returns true when ANSI styling should be emitted on `stream`.
 * Honors `NO_COLOR` (non-empty disables even when `FORCE_COLOR` is set),
 * `FORCE_COLOR` (`0`/`false` disables, any other non-empty enables), and `TERM=dumb`.
 */
export function colorEnabled(
	stream: ColorStream = process.stdout,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
	if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "") {
		const forced = env.FORCE_COLOR.trim().toLowerCase();
		return forced !== "0" && forced !== "false";
	}
	if (env.TERM === "dumb") return false;
	return Boolean(stream?.isTTY);
}

/** Removes VT/ANSI escape sequences for visible-width checks and plain comparisons. */
export const stripAnsi = stripVTControlCharacters;

export interface Style {
	readonly enabled: boolean;
	bold(text: string): string;
	dim(text: string): string;
	italic(text: string): string;
	underline(text: string): string;
	green(text: string): string;
	red(text: string): string;
	yellow(text: string): string;
	cyan(text: string): string;
	blue(text: string): string;
	magenta(text: string): string;
	gray(text: string): string;
	brand(text: string): string;
	heading(text: string): string;
	cmd(text: string): string;
	url(text: string): string;
	id(text: string): string;
	key(text: string): string;
	ok(text: string): string;
	warn(text: string): string;
	err(text: string): string;
	note(text: string): string;
	readonly sym: {
		readonly ok: string;
		readonly err: string;
		readonly warn: string;
		readonly note: string;
		readonly arrow: string;
	};
	harness(name: string): string;
	status(state: string): string;
	inlineCode(text: string): string;
	columns(rows: readonly (readonly string[])[], gap?: number): string[];
}

function paint(enabled: boolean, fmt: TextFormat, text: string): string {
	return enabled && text
		? styleText(fmt, text, { validateStream: false })
		: text;
}

const HARNESS_COLOR: Record<
	string,
	"yellow" | "green" | "blue" | "cyan" | "magenta"
> = {
	claude: "yellow",
	codex: "green",
	opencode: "blue",
	antigravity: "cyan",
	cursor: "cyan",
	copilot: "cyan",
	vscode: "cyan",
	pi: "magenta",
	omp: "magenta",
};

function statusFormat(state: string): TextFormat {
	const normalized = state.trim().toLowerCase();
	if (normalized === "busy" || normalized === "running") return "yellow";
	if (
		normalized === "idle" ||
		normalized === "ready" ||
		normalized === "delivered" ||
		normalized === "ok" ||
		normalized === "interrupted" ||
		normalized === "done"
	)
		return "green";
	if (
		normalized === "queued" ||
		normalized === "sent" ||
		normalized === "held" ||
		normalized === "pending"
	)
		return "cyan";
	if (
		normalized === "refused" ||
		normalized === "dead" ||
		normalized === "nacked" ||
		normalized === "failed" ||
		normalized === "error" ||
		normalized === "unsupported"
	)
		return "red";
	return "dim";
}

/** Creates a dynamic or static `Style` formatter backed by `node:util` `styleText`. */
export function createStyle(enabled: boolean | (() => boolean)): Style {
	const on = () => (typeof enabled === "function" ? enabled() : enabled);
	const apply = (fmt: TextFormat) => (text: string) => paint(on(), fmt, text);
	const ok = apply("green");
	const warn = apply("yellow");
	const err = apply("red");
	const dim = apply("dim");
	const cyan = apply("cyan");

	return {
		get enabled() {
			return on();
		},
		bold: apply("bold"),
		dim,
		italic: apply("italic"),
		underline: apply("underline"),
		green: ok,
		red: err,
		yellow: warn,
		cyan,
		blue: apply("blue"),
		magenta: apply("magenta"),
		gray: apply("gray"),
		brand: apply(["bold", "cyan"]),
		heading: apply("bold"),
		cmd: cyan,
		url: apply(["cyan", "underline"]),
		id: dim,
		key: dim,
		ok,
		warn,
		err,
		note: dim,
		sym: {
			get ok() {
				return ok("✓");
			},
			get err() {
				return err("✗");
			},
			get warn() {
				return warn("!");
			},
			get note() {
				return dim("·");
			},
			get arrow() {
				return dim("→");
			},
		},
		harness(name: string) {
			const fmt = HARNESS_COLOR[name.toLowerCase()] ?? "dim";
			return paint(on(), fmt, `[${name}]`);
		},
		status(state: string) {
			return paint(on(), statusFormat(state), state);
		},
		inlineCode(text: string) {
			return on() ? text.replace(/`([^`\n]+)`/g, (m) => cyan(m)) : text;
		},
		columns(rows: readonly (readonly string[])[], gap = 2) {
			if (!rows.length) return [];
			const widths: number[] = [];
			for (const row of rows) {
				for (let i = 0; i < row.length - 1; i++) {
					const width = stripVTControlCharacters(row[i] ?? "").length;
					if (width > (widths[i] ?? 0)) widths[i] = width;
				}
			}
			const pad = " ".repeat(gap);
			return rows.map((row) =>
				row
					.map((cell, i) => {
						if (i === row.length - 1) return cell;
						const visible = stripVTControlCharacters(cell).length;
						return cell + " ".repeat(Math.max(0, (widths[i] ?? 0) - visible));
					})
					.join(pad),
			);
		},
	};
}

/** Always unstyled formatter for tests, MCP responses, and plain pipes. */
export const plainStyle = createStyle(false);

/** Stdout-aware CLI formatter (`NO_COLOR`/`FORCE_COLOR`/`TERM=dumb`/TTY). */
export const style = createStyle(() => colorEnabled(process.stdout));

/** Stderr-aware CLI formatter (`NO_COLOR`/`FORCE_COLOR`/`TERM=dumb`/TTY). */
export const errStyle = createStyle(() => colorEnabled(process.stderr));
