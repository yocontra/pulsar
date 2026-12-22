import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPython3, spawnPtyShell } from "../src/service/pty.ts";
import { until } from "./helpers.ts";

test.skipIf(process.platform === "win32")(
	"the fallback shell stays alive when python3 is missing",
	async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pulsar-pty-"));
		const missing = join(cwd, "bin");
		expect(await findPython3([join(missing, "python3")], missing)).toBeNull();

		let out = "";
		const exits: Array<number | null> = [];
		const errors: Error[] = [];
		const pty = await spawnPtyShell({
			shell: "/bin/sh",
			cwd,
			cols: 80,
			rows: 24,
			env: process.env,
			python: join(missing, "python3"),
			onData: (chunk) => {
				out += chunk;
			},
			onExit: (code) => exits.push(code),
			onError: (err) => errors.push(err),
		});
		try {
			expect(pty.isPty).toBe(false);
			await new Promise((r) => setTimeout(r, 100));
			expect([exits, errors]).toEqual([[], []]);
			expect(pty.write("echo raw-$((40+2))\r")).toBe(true);
			await until(() => out.includes("raw-42"));
			expect(exits).toEqual([]);
		} finally {
			await pty.kill();
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);
