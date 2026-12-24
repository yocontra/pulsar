import { describe, expect, test } from "bun:test";
import {
	decode,
	encode,
	type ItermDeps,
	itermHost,
	renderBuffer,
} from "../src/iterm.ts";

type Line = { text: string; soft?: boolean; styles?: Buffer[]; cells?: Buffer };
const coord = (x: number, y: number) =>
	encode([
		[1, x],
		[2, y],
	]);
const screen = (lines: Line[], cursor: [number, number], first = 0) =>
	encode([
		...lines.map((l): [number, Buffer] => [
			3,
			encode([
				[1, l.text],
				...(l.cells ? [[2, l.cells] as [number, Buffer]] : []),
				[3, l.soft ? 2 : 1],
				...(l.styles ?? []).map((s): [number, Buffer] => [4, s]),
			]),
		]),
		[4, coord(...cursor)],
		[6, encode([[1, encode([[1, coord(0, first)]])]])],
	]);
const plain = (s: string) => Bun.stripANSI(s);

function fake(over: Partial<ItermDeps> = {}) {
	const sent: { session: string; text: string; quiet: boolean }[] = [];
	const ttys: Record<string, string> = { A: "/dev/ttys001", B: "/dev/ttys002" };
	let connects = 0;
	const text = (b: number | Buffer | undefined) => String(b ?? "");
	const deps: ItermDeps = {
		tty: async (pid) => (pid === 42 ? "/dev/ttys002" : null),
		inIterm: async () => true,
		async connect() {
			connects++;
			return {
				closed: false,
				async call(field, body) {
					const q = decode(encode(body));
					if (field === 106) {
						const node = (id: string) => encode([[1, encode([[1, id]])]]);
						const split = encode([[2, encode([[2, node("B")]])]]);
						const tab = encode([
							[
								3,
								encode([
									[2, node("A")],
									[2, split],
								]),
							],
						]);
						return encode([[1, encode([[1, tab]])]]);
					}
					if (field === 115)
						// iTerm2 writes "/" as "\/" in its JSON values.
						return encode([
							[2, `"${ttys[text(q.get(1)?.[0])]!.replaceAll("/", "\\/")}"`],
						]);
					if (field === 107) {
						sent.push({
							session: text(q.get(1)?.[0]),
							text: text(q.get(2)?.[0]),
							quiet: q.get(3)?.[0] === 1,
						});
						return Buffer.alloc(0);
					}
					return screen([{ text: "hello" }], [0, 0]);
				},
			};
		},
		...over,
	};
	return { host: itermHost(deps), sent, connects: () => connects };
}

describe("iTerm2 sessions", () => {
	test("finds the session by terminal device and types only while the agent owns it", async () => {
		let tty: string | null = "/dev/ttys002";
		const f = fake({ tty: async () => tty });
		const ref = await f.host.find(42);
		expect(ref).toEqual({ session: "B", pid: 42, tty: "/dev/ttys002" });
		expect(await f.host.send(ref!, "\x1b[A")).toBe(true);
		expect(f.sent).toEqual([{ session: "B", text: "\x1b[A", quiet: true }]);
		expect(plain((await f.host.capture(ref!, 80))!)).toBe("hello");
		expect(f.connects()).toBe(1);
		for (const other of [null, "/dev/ttys001"]) {
			tty = other;
			expect(await f.host.send(ref!, "1")).toBe(false);
			expect(await f.host.capture(ref!, 80)).toBeNull();
		}
		expect(f.sent.length).toBe(1);
	});

	test("does not touch iTerm2 for an agent in another terminal app", async () => {
		const f = fake({ inIterm: async () => false });
		expect(await f.host.find(42)).toBeNull();
		expect(f.connects()).toBe(0);
	});

	test("draws colors, joins wrapped lines, shortens rules, and drops control characters", () => {
		const red = encode([
			[1, 1],
			[9, true],
			[22, 3],
		]);
		const out = renderBuffer(
			screen(
				[
					{ text: "red  ", styles: [red] },
					{ text: "a long ", soft: true },
					{ text: "line" },
					{ text: "─".repeat(200) },
					{ text: "x\x1b]0;t\x07y" },
					{ text: "" },
				],
				[1, 12],
				10,
			),
			40,
		);
		expect(out).toContain("\x1b[0;1;38;5;1mred");
		const rows = plain(out).split("\r\n");
		expect(rows).toEqual(["red", "a long line", "─".repeat(40), "x ]0;t y"]);
		expect(out).toContain("l\x1b[0m\x1b[7mi");
	});
});
