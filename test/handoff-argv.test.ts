import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { HANDOFF_ARGV, handoffArgv } from "../src/handoff-argv.ts";
import { HARNESSES } from "../src/harness-catalog/catalog.ts";

test("pulsar handoff --to <harness> starts a known harness binary with the message as its last argument", () => {
	for (const [id, argv] of Object.entries(HANDOFF_ARGV)) {
		const harness = HARNESSES.find((h) => h.id === id);
		expect<string | undefined>(harness?.id).toBe(id);
		const cmd = argv("take over");
		expect(cmd[0]).toBe(harness!.bin);
		expect(cmd.at(-1)).toBe("take over");
	}
	expect(handoffArgv("agy", "take over")).toEqual(["agy", "-i", "take over"]);
	expect(handoffArgv("constructor", "x")).toBeNull();
	expect(Object.hasOwn(HANDOFF_ARGV, "constructor")).toBe(false);
});

test("pulsar inspect --help and pulsar handoff --help exit cleanly with usage", () => {
	const cli = join(import.meta.dir, "..", "src", "cli.ts");
	const inspectHelp = execFileSync(
		process.execPath,
		[cli, "inspect", "--help"],
		{
			encoding: "utf8",
		},
	);
	expect(inspectHelp).toContain("usage: pulsar inspect");
	expect(inspectHelp).toContain("--note");
	expect(inspectHelp).toContain("--search");
	const handoffHelp = execFileSync(
		process.execPath,
		[cli, "handoff", "--help"],
		{
			encoding: "utf8",
		},
	);
	expect(handoffHelp).toContain("usage: pulsar handoff");
});
