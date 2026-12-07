import { expect, test } from "bun:test";
import { HANDOFF_ARGV } from "../src/handoff-argv.ts";
import { HARNESSES } from "../src/harnesses/catalog.ts";

test("pulsar handoff --to <harness> starts a known harness binary with the message as its last argument", () => {
	for (const [id, argv] of Object.entries(HANDOFF_ARGV)) {
		const harness = HARNESSES.find((h) => h.id === id);
		expect(harness, id).toBeDefined();
		const cmd = argv("take over");
		expect(cmd[0]).toBe(harness!.bin);
		expect(cmd.at(-1)).toBe("take over");
	}
	expect(Object.hasOwn(HANDOFF_ARGV, "constructor")).toBe(false);
});
