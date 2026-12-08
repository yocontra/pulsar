import { describe, expect, test } from "bun:test";
import {
	launcherArgs,
	type ServiceEnv,
	serviceVariables,
	taskXml,
	windowsLauncher,
	winQuote,
} from "../src/setup/service.ts";

const env: ServiceEnv = {
	platform: "win32",
	home: "C:\\Users\\Ada",
	uid: 0,
	node: "C:\\Program Files\\nodejs\\node.exe",
	installDir: "C:\\Users\\Ada\\.local\\share\\pulsar\\current",
	stateDir: "C:\\Users\\Ada\\.local\\state\\pulsar",
	env: { PATH: "C:\\Program Files\\nodejs", PULSAR_HOME: 'C:\\odd "dir"' },
	run: async () => ({ ok: true, stdout: "", stderr: "" }),
};

describe("Windows background service", () => {
	test("arguments are quoted the way Windows splits them", () => {
		expect(winQuote("plain")).toBe("plain");
		expect(winQuote("C:\\Program Files\\x")).toBe('"C:\\Program Files\\x"');
		expect(winQuote('say "hi"')).toBe('"say \\"hi\\""');
		// Backslashes before a closing quote are doubled.
		expect(winQuote("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
		expect(winQuote("")).toBe('""');
	});

	test("the launcher sets the variables, runs node hidden, logs, and exits with its code", () => {
		const v = windowsLauncher(env);
		expect(v).toContain('Set e = sh.Environment("Process")');
		// VBScript doubles quotes inside a string.
		expect(v).toContain('e("PULSAR_HOME") = "C:\\odd ""dir"""');
		expect(v).toMatch(/sh\.Run\(.*, 0, True\)/);
		expect(v).toContain("service.log");
		expect(v).toContain("WScript.Quit code");
		expect(v.includes("\r\n")).toBe(true);
		// Doctor reads the command back.
		const args = launcherArgs(v);
		expect(args[0]).toBe(env.node);
		expect(args).toContain("daemon");
		expect(args.at(-1)).toBe("--service");
		expect(args).toContain(`${env.installDir}\\dist\\cli.js`);
	});

	test("the task starts at logon, restarts on failure and never times out", () => {
		const x = taskXml(env, `${env.stateDir}\\service.vbs`);
		expect(x).toContain("<LogonTrigger>");
		expect(x).toContain("<RestartOnFailure>");
		expect(x).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
		expect(x).toContain("<Command>wscript.exe</Command>");
		expect(x).toContain("service.vbs");
		expect(x).toContain("<LogonType>InteractiveToken</LogonType>");
	});

	test("the service PATH puts node and Tailscale first and keeps the user's PATH", () => {
		const out = serviceVariables(
			{
				Path: "C:\\Windows;C:\\tools",
				ProgramFiles: "C:\\Program Files",
				PULSAR_HOME: "C:\\p",
			},
			env.node,
			"win32",
		);
		expect(out.PATH?.split(";").slice(0, 2)).toEqual([
			"C:\\Program Files\\nodejs",
			"C:\\Program Files\\Tailscale",
		]);
		expect(out.PATH).toContain("C:\\tools");
		expect(out.PULSAR_HOME).toBe("C:\\p");
	});

	test("windowsLauncher quotes cmd metacharacters in paths and escapes env newlines", () => {
		const v = windowsLauncher({
			...env,
			stateDir: "C:\\Users\\R&D\\.local\\state\\pulsar",
			env: { MULTILINE: "line1\nline2" },
		});
		expect(v).toContain('"C:\\Users\\R&D\\.local\\state\\pulsar\\service.log"');
		expect(v).toContain('e("MULTILINE") = "line1" & vbCrLf & "line2"');
		expect(() =>
			windowsLauncher({
				...env,
				stateDir: "C:\\Users\\bad\npath",
			}),
		).toThrow();
	});
});
