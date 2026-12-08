import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platformCommand, shebangInterpreter } from "../src/win-command.ts";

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
});

test.skipIf(process.platform === "win32")(
	"platformCommand leaves commands alone off Windows",
	() => {
		expect(platformCommand("gh", ["pr", "view"])).toEqual({
			cmd: "gh",
			args: ["pr", "view"],
		});
	},
);
