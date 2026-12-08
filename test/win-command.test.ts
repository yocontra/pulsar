import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	platformCommandAsync,
	shebangInterpreterAsync,
} from "../src/win-command.ts";
import {
	platformCommand,
	shebangInterpreter,
} from "../src/win-command-sync.ts";

const dir = mkdtempSync(join(tmpdir(), "pulsar-wincmd-"));
const file = (name: string, body: string) => {
	const p = join(dir, name);
	writeFileSync(p, body);
	return p;
};

describe("shebangInterpreter", () => {
	test("/bin/sh, env X, a Windows path, none", () => {
		expect(shebangInterpreter(file("a", "#!/bin/sh\necho\n"))).toBe("sh");
		expect(shebangInterpreter(file("b", "#!/usr/bin/env node\n"))).toBe("node");
		expect(shebangInterpreter(file("c", "#!C:\\node\\node.exe\n"))).toBe(
			"C:\\node\\node.exe",
		);
		expect(shebangInterpreter(file("d", "echo hi\n"))).toBeNull();
		expect(shebangInterpreter(join(dir, "missing"))).toBeNull();
	});

	test("async interpreter lookup matches sync", async () => {
		expect(await shebangInterpreterAsync(file("aa", "#!/bin/sh\n"))).toBe("sh");
		expect(
			await shebangInterpreterAsync(file("bb", "#!/usr/bin/env python3\n")),
		).toBe("python3");
		expect(await shebangInterpreterAsync(join(dir, "missing"))).toBeNull();
	});
});

test.skipIf(process.platform === "win32")(
	"platformCommand leaves commands alone off Windows",
	async () => {
		expect(platformCommand("gh", ["pr", "view"])).toEqual({
			cmd: "gh",
			args: ["pr", "view"],
		});
		expect(await platformCommandAsync("gh", ["pr", "view"])).toEqual({
			cmd: "gh",
			args: ["pr", "view"],
		});
	},
);
