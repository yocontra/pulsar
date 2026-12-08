import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	cmdShellCommand,
	envValue,
	platformCommandAsync,
	resolveCommandAsync,
	shebangInterpreterAsync,
} from "../src/win-command.ts";
import {
	platformCommand,
	shebangInterpreter,
} from "../src/win-command-sync.ts";

const dir = mkdtempSync(join(tmpdir(), "pulsar-wincmd-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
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

describe("Windows command resolution and shell wrapping", () => {
	test("envValue matches variable names case-insensitively", () => {
		expect(
			envValue({ COMSPEC: "C:\\Windows\\System32\\cmd.exe" }, "ComSpec"),
		).toBe("C:\\Windows\\System32\\cmd.exe");
		expect(envValue({ Path: "C:\\bin" }, "PATH")).toBe("C:\\bin");
	});

	test("resolveCommandAsync prefers PATHEXT in same dir while honoring earlier PATH dirs", async () => {
		const binA = join(dir, "binA");
		const binB = join(dir, "binB");
		mkdirSync(binA, { recursive: true });
		mkdirSync(binB, { recursive: true });
		writeFileSync(join(binA, "tool"), "#!/bin/sh\n");
		writeFileSync(join(binA, "tool.cmd"), "@echo off\r\n");
		writeFileSync(join(binA, "early"), "#!/bin/sh\n");
		writeFileSync(join(binB, "early.cmd"), "@echo off\r\n");
		const env = {
			PATH: [binA, binB].join(delimiter),
			PATHEXT: ".exe;.cmd",
		};
		expect(await resolveCommandAsync("tool", env)).toBe(join(binA, "tool.cmd"));
		expect(await resolveCommandAsync("early", env)).toBe(join(binA, "early"));
		expect(await resolveCommandAsync("missing-cmd", env)).toBeUndefined();
	});

	test("cmdShellCommand double-escapes batch scripts and rejects control newlines", () => {
		const cmdWrapped = cmdShellCommand(
			"C:\\Users\\Ada\\.local\\bin\\pulsar.cmd",
			["a&b"],
			"C:\\Users\\Ada\\.local\\bin\\pulsar.cmd",
			{ COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
		);
		expect(cmdWrapped.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
		expect(cmdWrapped.windowsVerbatimArguments).toBe(true);
		expect(cmdWrapped.args[3]).toContain("^^^&");

		const batWrapped = cmdShellCommand(
			"C:\\tools\\run.bat",
			["a&b"],
			"C:\\tools\\run.bat",
			{},
		);
		expect(batWrapped.args[3]).toContain("^^^&");

		expect(() =>
			cmdShellCommand("tool.cmd", ["bad\narg"], "tool.cmd", {}),
		).toThrow();
		expect(() =>
			cmdShellCommand("tool.cmd", ["bad\0arg"], "tool.cmd", {}),
		).toThrow();
	});
});
