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
	test("quoting, launcher, task XML, PATH, and metacharacter escaping", () => {
		expect(winQuote("plain")).toBe("plain");
		expect(winQuote("C:\\Program Files\\x")).toBe('"C:\\Program Files\\x"');
		expect(winQuote('say "hi"')).toBe('"say \\"hi\\""');
		expect(winQuote("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
		expect(winQuote("")).toBe('""');

		const v = windowsLauncher(env);
		expect(v).toContain('Set e = sh.Environment("Process")');
		expect(v).toContain('e("PULSAR_HOME") = "C:\\odd ""dir"""');
		expect(v).toMatch(/sh\.Run\(.*, 0, True\)/);
		expect(v).toContain("service.log");
		expect(v).toContain("WScript.Quit code");
		expect(v.includes("\r\n")).toBe(true);
		const args = launcherArgs(v);
		expect(args[0]).toBe(env.node);
		expect(args).toContain("daemon");
		expect(args.at(-1)).toBe("--service");
		expect(args).toContain(`${env.installDir}\\dist\\cli.js`);

		const x = taskXml(env, `${env.stateDir}\\service.vbs`);
		expect(x).toContain("<LogonTrigger>");
		expect(x).toContain("<RestartOnFailure>");
		expect(x).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
		expect(x).toContain("<Priority>5</Priority>");
		expect(x).toContain("<Command>wscript.exe</Command>");
		expect(x).toContain("<LogonType>InteractiveToken</LogonType>");

		const vars = serviceVariables(
			{
				Path: "C:\\Windows;C:\\tools",
				ProgramFiles: "C:\\Program Files",
				PULSAR_HOME: "C:\\p",
			},
			env.node,
			"win32",
		);
		expect(vars.PATH?.split(";").slice(0, 2)).toEqual([
			"C:\\Program Files\\nodejs",
			"C:\\Program Files\\Tailscale",
		]);
		expect(vars.PATH).toContain("C:\\tools");
		expect(vars.PULSAR_HOME).toBe("C:\\p");

		const esc = windowsLauncher({
			...env,
			stateDir: "C:\\Users\\R&D\\.local\\state\\pulsar",
			env: { MULTILINE: "line1\nline2" },
		});
		expect(esc).toContain(
			'"C:\\Users\\R&D\\.local\\state\\pulsar\\service.log"',
		);
		expect(esc).toContain('e("MULTILINE") = "line1" & vbCrLf & "line2"');
		expect(() =>
			windowsLauncher({ ...env, stateDir: "C:\\Users\\bad\npath" }),
		).toThrow();
	});
});
