import { writeSync } from "node:fs";
import { styleText } from "node:util";
import { colorEnabled } from "../style.ts";

/**
 * The Pulsar logo (docs/assets/logo.svg) as ASCII art: an orange core, three
 * rings from blue to violet, four satellite dots. `pulsar setup` plays it as a
 * short "shimmer reveal": every cell starts as a random glyph and settles from
 * the core outward, then one bright band sweeps across.
 */

type Element = "core" | "dot" | "r1" | "r2" | "r3";
type RGB = readonly [number, number, number];

interface Cell {
	ch: string;
	el: Element;
	/** 0 at the centre, 1 at the outer ring. */
	dist: number;
	/** The svg-space point the cell samples, for the ring gradient. */
	x: number;
	y: number;
	/** Index of the dot, for its colour. */
	dot?: number;
}

const W = 29;
const H = 13;
/** Rows of the grid that hold any glyph (the top and bottom rows are empty). */
const TOP = 1;
const ROWS = H - 2;
const DOTS: readonly [number, number, number, RGB][] = [
	[689, 335, 30, [0x9f, 0xd0, 0xff]],
	[262, 579, 26, [0xb6, 0xa9, 0xff]],
	[767, 766, 24, [0x7c, 0xc0, 0xff]],
	[300, 226, 22, [0xff, 0xc2, 0x4d]],
];
const RING: Record<"r1" | "r2" | "r3", { r: number; w: number; o: number }> = {
	r1: { r: 150, w: 44, o: 1 },
	r2: { r: 250, w: 40, o: 0.72 },
	r3: { r: 360, w: 40, o: 0.45 },
};
const RAMP: Record<Element, string> = {
	core: "*%@",
	dot: "oOO",
	r1: "=*#",
	r2: "-=+",
	r3: ".:-",
};
const ORDER: Element[] = ["core", "dot", "r1", "r2", "r3"];
const NOISE = "@%#*+=-:.";
const BG: RGB = [0x12, 0x17, 0x35];
const WORD = "P U L S A R";

function hit(el: Element, x: number, y: number, r: number): number {
	if (el === "core") return r < 80 ? 0 : -1;
	if (el === "dot")
		return DOTS.findIndex(([cx, cy, cr]) => Math.hypot(x - cx, y - cy) < cr);
	const ring = RING[el];
	return Math.abs(r - ring.r) <= ring.w / 2 ? 0 : -1;
}

/** Samples the svg geometry onto the grid, 8×16 points per cell. */
function buildGrid(): (Cell | null)[][] {
	const grid: (Cell | null)[][] = [];
	const SX = 8;
	const SY = 16;
	for (let row = TOP; row < TOP + ROWS; row++) {
		const line: (Cell | null)[] = [];
		for (let col = 0; col < W; col++) {
			const cov = new Map<Element, number>();
			let dot: number | undefined;
			for (let i = 0; i < SX; i++)
				for (let j = 0; j < SY; j++) {
					const x = ((col + (i + 0.5) / SX) * 1024) / W;
					const y = ((row + (j + 0.5) / SY) * 1024) / H;
					const r = Math.hypot(x - 512, y - 512);
					for (const el of ORDER) {
						const h = hit(el, x, y, r);
						if (h < 0) continue;
						if (el === "dot") dot = h;
						cov.set(el, (cov.get(el) ?? 0) + 1 / (SX * SY));
						break;
					}
				}
			const cx = ((col + 0.5) * 1024) / W;
			const cy = ((row + 0.5) * 1024) / H;
			const el = ORDER.find((e) => (cov.get(e) ?? 0) > 0.12);
			line.push(
				el
					? {
							ch: RAMP[el][
								Math.min(2, Math.floor((cov.get(el) ?? 0) * 3.2))
							] as string,
							el,
							dist: Math.min(1, Math.hypot(cx - 512, cy - 512) / 380),
							x: cx,
							y: cy,
							...(el === "dot" ? { dot } : {}),
						}
					: null,
			);
		}
		grid.push(line);
	}
	return grid;
}

let cached: (Cell | null)[][] | undefined;
const grid = () => {
	cached ??= buildGrid();
	return cached;
};

const lerp = (a: RGB, b: RGB, t: number): RGB => [
	a[0] + (b[0] - a[0]) * t,
	a[1] + (b[1] - a[1]) * t,
	a[2] + (b[2] - a[2]) * t,
];

function cellColor(c: Cell): RGB {
	if (c.el === "core") {
		const t = Math.min(1, c.dist / 0.21);
		return t < 0.5
			? lerp([0xff, 0xf3, 0xd1], [0xff, 0xc2, 0x4d], t * 2)
			: lerp([0xff, 0xc2, 0x4d], [0xf0, 0x8a, 0x12], (t - 0.5) * 2);
	}
	if (c.el === "dot") return DOTS[c.dot ?? 0]?.[3] ?? [0x9f, 0xd0, 0xff];
	const ring = lerp([0x7c, 0xc0, 0xff], [0x8d, 0x7b, 0xff], (c.x + c.y) / 2048);
	return lerp(BG, ring, RING[c.el].o);
}

/** Deterministic noise in [0, 1) for a cell and a frame. */
function noise(a: number, b: number, c: number): number {
	let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export type ColorMode = "truecolor" | "basic" | "none";

const BASIC: Record<Element, Parameters<typeof styleText>[0]> = {
	core: ["bold", "yellow"],
	dot: "cyan",
	r1: "cyan",
	r2: "blue",
	r3: "magenta",
};

function paint(ch: string, rgb: RGB, mode: ColorMode, el: Element): string {
	if (mode === "none" || ch === " ") return ch;
	if (mode === "basic")
		return styleText(BASIC[el], ch, { validateStream: false });
	const [r, g, b] = rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))));
	return `\x1b[38;2;${r};${g};${b}m${ch}\x1b[39m`;
}

/** Seconds the animation runs; frames past it are the settled logo. */
export const LOGO_SECONDS = 1.2;
const REVEAL_END = 0.82;

/** When cell (row, col) settles: the core first, then outward, with jitter. */
const settleAt = (c: Cell, row: number, col: number) =>
	0.06 + 0.56 * c.dist + 0.14 * noise(row, col, 7);

/** Brightens toward white inside the band that sweeps across after the reveal. */
function shimmer(t: number, row: number, col: number): number {
	if (t < REVEAL_END || t >= LOGO_SECONDS) return 0;
	const p = (t - REVEAL_END) / (LOGO_SECONDS - REVEAL_END);
	const centre = -0.15 + p * 1.3;
	const d = (col / (W + WORD.length + 4) + row / ROWS) / 2;
	const off = Math.abs(d - centre);
	return off < 0.09 ? 0.75 * (1 - off / 0.09) : 0;
}

export interface LogoOptions {
	/** The line under the wordmark, e.g. "2.3.0 · new install". */
	subtitle: string;
	color: ColorMode;
	/** Leave out the wordmark beside the logo (narrow terminals). */
	bare?: boolean;
}

/**
 * One frame of the logo at `t` seconds (≥ LOGO_SECONDS: the settled logo), as
 * lines. Pure: the same `t` always gives the same frame.
 */
export function logoFrame(t: number, opts: LogoOptions): string[] {
	const frame = Math.floor(t * 30);
	const g = grid();
	const mid = Math.floor(ROWS / 2);
	return g.map((line, row) => {
		let out = "";
		for (let col = 0; col < W; col++) {
			const c = line[col];
			if (!c) {
				out += " ";
				continue;
			}
			const at = settleAt(c, row, col);
			let ch = c.ch;
			let rgb = cellColor(c);
			if (t < at - 0.3) ch = " ";
			else if (t < at) {
				// Not settled yet: a random glyph, dimmed.
				ch = NOISE[Math.floor(noise(row, col, frame) * NOISE.length)] as string;
				rgb = lerp(BG, rgb, 0.55);
			} else if (t < at + 0.1) rgb = lerp(rgb, [255, 255, 255], 0.5);
			const s = shimmer(t, row, col);
			if (s) rgb = lerp(rgb, [255, 255, 255], s);
			out += paint(ch, rgb, opts.color, c.el);
		}
		if (opts.bare) return out.trimEnd();
		if (row === mid - 1) out += `   ${wordmark(t, row, opts.color)}`;
		else if (row === mid + 1)
			out += `   ${opts.color === "none" ? opts.subtitle : styleText("dim", opts.subtitle, { validateStream: false })}`;
		return out.trimEnd();
	});
}

function wordmark(t: number, row: number, mode: ColorMode): string {
	const frame = Math.floor(t * 30);
	let out = "";
	for (let i = 0; i < WORD.length; i++) {
		const target = WORD[i] as string;
		if (target === " ") {
			out += " ";
			continue;
		}
		const at = 0.4 + i * 0.03;
		const ch =
			t < at - 0.25
				? " "
				: t < at
					? (NOISE[Math.floor(noise(row, i, frame) * NOISE.length)] as string)
					: target;
		let rgb = lerp([0x7c, 0xc0, 0xff], [0x8d, 0x7b, 0xff], i / WORD.length);
		const s = shimmer(t, row, W + 3 + i);
		if (s) rgb = lerp(rgb, [255, 255, 255], s);
		out +=
			mode === "none"
				? ch
				: mode === "basic"
					? styleText(["bold", "cyan"], ch, { validateStream: false })
					: `\x1b[1m${paint(ch, rgb, mode, "r1")}\x1b[22m`;
	}
	return out;
}

/** Visible width of the logo with its wordmark, for the terminal-width check. */
export const LOGO_WIDTH = W + 3 + 22;

/** How the logo can be shown on `stream`: animated, static, or not at all (null). */
export function logoMode(
	stream: NodeJS.WriteStream = process.stdout,
	env: NodeJS.ProcessEnv = process.env,
): { color: ColorMode; animate: boolean } | null {
	if (!stream.isTTY || (stream.columns ?? 80) < W + 2) return null;
	const color: ColorMode = !colorEnabled(stream, env)
		? "none"
		: /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "")
			? "truecolor"
			: "basic";
	const animate =
		color === "truecolor" &&
		!env.CI &&
		!env.PULSAR_NO_ANIMATION &&
		!!process.stdin.isTTY;
	return { color, animate };
}

/**
 * Prints the logo; animates it first when `animate`. Redraws in place with
 * relative cursor moves and always gives the cursor back, even on Ctrl-C.
 */
export async function showLogo(
	subtitle: string,
	mode: { color: ColorMode; animate: boolean },
	stream: NodeJS.WriteStream = process.stdout,
): Promise<void> {
	const opts: LogoOptions = {
		subtitle,
		color: mode.color,
		bare: (stream.columns ?? 80) < LOGO_WIDTH,
	};
	const draw = (t: number, first: boolean) => {
		const lines = logoFrame(t, opts);
		stream.write(
			`${first ? "" : `\x1b[${lines.length}A`}${lines.map((l) => `\r\x1b[2K${l}`).join("\n")}\n`,
		);
	};
	if (!mode.animate) {
		draw(LOGO_SECONDS, true);
		return;
	}
	// Synchronous: a plain write may not reach the terminal before exit.
	const restore = () => {
		try {
			writeSync((stream as { fd?: number }).fd ?? 1, "\x1b[?25h");
		} catch {}
	};
	const onSigint = () => {
		restore();
		process.exit(130);
	};
	process.once("SIGINT", onSigint);
	process.once("exit", restore);
	stream.write("\x1b[?25l");
	try {
		const start = performance.now();
		draw(0, true);
		for (;;) {
			await new Promise((r) => setTimeout(r, 33));
			const t = (performance.now() - start) / 1000;
			draw(Math.min(t, LOGO_SECONDS), false);
			if (t >= LOGO_SECONDS) break;
		}
	} finally {
		restore();
		process.off("SIGINT", onSigint);
		process.off("exit", restore);
	}
}
