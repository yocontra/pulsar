import { describe, expect, test } from "bun:test";
import { builtinsFor } from "../src/harnesses/builtins.ts";

const HARNESSES = [
	"claude",
	"codex",
	"opencode",
	"pi",
	"omp",
	"kilo",
	"kiro",
	"antigravity",
];
const command = (harness: string, name: string) =>
	builtinsFor(harness, null)?.commands.find((c) => c.name === name);

describe("builtin command tables", () => {
	test('a "|" in the args keeps the whole hint and the flag', () => {
		expect(command("antigravity", "copy")).toMatchObject({
			args: "[n|btw]",
			terminalOnly: true,
		});
		expect(command("claude", "tui")).toMatchObject({
			args: "<classic|fullscreen>",
			dialog: true,
		});
		expect(command("codex", "rc")).toMatchObject({
			args: "[on|off]",
			dialog: true,
		});
		const plain = command("codex", "tui");
		expect(plain?.dialog).toBe(true);
		expect(plain?.args).toBeUndefined();
	});

	test("no args hint is cut inside a bracket", () => {
		let rows = 0;
		for (const harness of HARNESSES)
			for (const c of builtinsFor(harness, null)?.commands ?? []) {
				rows++;
				const count = (ch: string) => (c.args ?? "").split(ch).length - 1;
				for (const [open, close] of ["[]", "<>", "()"])
					expect(`${harness}/${c.name} ${count(open!)}`).toBe(
						`${harness}/${c.name} ${count(close!)}`,
					);
			}
		expect(rows).toBeGreaterThan(100);
	});
});
