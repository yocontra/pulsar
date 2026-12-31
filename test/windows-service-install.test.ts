import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { win32 } from "node:path";
import {
	installService,
	type ServiceEnv,
	serviceNeedsRepair,
	serviceStatus,
	windowsLauncher,
} from "../src/setup/service.ts";
import { withTempDir } from "./helpers.ts";

const ok = { ok: true, stdout: "", stderr: "" };

// The launcher path uses win32 separators, so on other systems it becomes one
// odd file name in the current folder. Run in the temporary folder.
async function withService(
	query: string,
	fn: (env: ServiceEnv, launcher: string) => Promise<void>,
) {
	await withTempDir("pulsar-winsvc-", async (dir) => {
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			const env: ServiceEnv = {
				platform: "win32",
				home: dir,
				uid: 0,
				node: "C:\\Program Files\\nodejs\\node.exe",
				installDir: "C:\\Users\\José\\.local\\share\\pulsar\\current",
				stateDir: dir,
				env: { PATH: "C:\\Users\\José\\bin" },
				run: async (_cmd, args) =>
					args[0] === "/Query" ? { ...ok, stdout: query } : ok,
				wait: async () => {},
			};
			await fn(env, win32.join(dir, "service.vbs"));
		} finally {
			process.chdir(cwd);
		}
	});
}

test("the Windows launcher is UTF-16 with a BOM, and an old UTF-8 one is outdated", () =>
	withService("Status: Running\r\n", async (env, launcher) => {
		expect((await installService(env)).change).toBe("installed");
		const bytes = readFileSync(launcher);
		expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
		expect(bytes.toString("utf16le", 2)).toBe(windowsLauncher(env));
		expect(await serviceNeedsRepair(env)).toBeNull();
		expect((await installService(env)).change).toBe("restarted");
		const cli = "C:\\Users\\José\\.local\\share\\pulsar\\current\\dist\\cli.js";
		expect((await serviceStatus(env))?.args).toContain(cli);

		writeFileSync(launcher, windowsLauncher(env));
		expect(await serviceNeedsRepair(env)).toBe("outdated");
		expect((await serviceStatus(env))?.args).toContain(cli);
		expect((await installService(env)).change).toBe("updated");
		expect(await serviceNeedsRepair(env)).toBeNull();
	}));

test("a translated task state is unknown, not stopped", async () => {
	for (const [query, running, repair] of [
		["Status: Running\r\n", true, null],
		["Status: Ready\r\n", false, "stopped"],
		["Status: Wird ausgeführt\r\n", null, null],
		["Estado: En ejecución\r\n", null, null],
	] as const)
		await withService(query, async (env) => {
			await installService(env);
			const status = await serviceStatus(env);
			expect(status?.loaded).toBe(true);
			expect(status?.running).toBe(running);
			expect(typeof status?.inspectionError === "string").toBe(
				running === null,
			);
			expect(await serviceNeedsRepair(env)).toBe(repair);
		});
});
