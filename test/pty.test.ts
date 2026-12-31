import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const python = process.platform === "win32" ? null : await findPython3();

async function withPty(
	shell: string,
	run: (
		pty: Awaited<ReturnType<typeof spawnPtyShell>>,
		seen: { out: string; exits: Array<number | null> },
	) => Promise<void>,
) {
	const cwd = mkdtempSync(join(tmpdir(), "pulsar-pty-"));
	const seen = { out: "", exits: [] as Array<number | null> };
	const script = join(cwd, "shell");
	writeFileSync(script, shell, { mode: 0o755 });
	const pty = await spawnPtyShell({
		shell: script,
		cwd,
		cols: 80,
		rows: 24,
		env: process.env,
		onData: (chunk) => {
			seen.out += chunk;
		},
		onExit: (code) => seen.exits.push(code),
		onError: () => {},
	});
	try {
		await run(pty, seen);
	} finally {
		await pty.kill();
		rmSync(cwd, { recursive: true, force: true });
	}
}

test.skipIf(!python)(
	"a large paste into a program that echoes does not freeze the terminal",
	() =>
		withPty(
			"#!/bin/sh\nstty raw -echo\necho ready\nexec cat\n",
			async (pty, seen) => {
				await until(() => seen.out.includes("ready"));
				pty.write("x".repeat(16_000));
				await until(() => seen.out.split("x").length > 16_000);
				pty.write("after");
				await until(() => seen.out.includes("after"));
			},
		),
);

test.skipIf(!python)(
	"the exit code is kept when the terminal ends before the shell can be reaped",
	async () => {
		const codes: Array<number | null> = [];
		const one = () =>
			withPty("#!/bin/sh\nexec /bin/sh\n", async (pty, seen) => {
				await until(() => seen.out.length > 0, 10_000);
				await new Promise((r) => setTimeout(r, 60));
				pty.write("exit 7\r");
				await until(() => seen.exits.length > 0, 10_000);
				codes.push(...seen.exits);
			});
		for (let i = 0; i < 10; i++)
			await Promise.all(Array.from({ length: 6 }, one));
		expect(codes.filter((c) => c !== 7)).toEqual([]);
	},
	30_000,
);

test.skipIf(!python)(
	"input stays accepted while the program does not read it",
	() =>
		withPty(
			"#!/bin/sh\nstty raw -echo\necho ready\nexec sleep 60\n",
			async (pty, seen) => {
				await until(() => seen.out.includes("ready"));
				const accepted: boolean[] = [];
				for (let i = 0; i < 40; i++)
					accepted.push(pty.write("x".repeat(16_000)));
				expect(accepted).not.toContain(false);
			},
		),
);
