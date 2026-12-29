import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "./helpers.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const dirs: string[] = [];

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function runCli(env: NodeJS.ProcessEnv, args: string[]) {
	return new Promise<{ code: number | null; out: string; err: string }>(
		(resolve) => {
			const child = spawn(process.execPath, [cli, ...args], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 20_000,
			});
			let out = "";
			let err = "";
			child.stdout.on("data", (c) => (out += String(c)));
			child.stderr.on("data", (c) => (err += String(c)));
			child.on("close", (code) => resolve({ code, out, err }));
		},
	);
}

describe("pulsar plugin CLI", () => {
	test("installs local plugin using pulsar/plugin, runs command, toggles builtins, and blocks builtin uninstall", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-pcli-home-"));
		const fixture = mkdtempSync(join(tmpdir(), "pulsar-pcli-fix-"));
		dirs.push(home, fixture);

		writeFileSync(
			join(fixture, "package.json"),
			JSON.stringify({
				name: "fixture-hello",
				type: "module",
				main: "index.js",
			}),
		);
		writeFileSync(
			join(fixture, "index.js"),
			`import { definePlugin } from "pulsar/plugin";
export default definePlugin({
	id: "hello-ext",
	name: "Hello Extension",
	version: "0.1.0",
	commands: [
		{
			name: "greet",
			synopsis: "greet [name]",
			summary: "say hello from a plugin",
			usage: "usage: pulsar greet [name]",
			run(args) {
				console.log("hi " + (args[0] || "world"));
				return 0;
			}
		}
	]
});
`,
		);

		const env = childEnv({
			HOME: home,
			PULSAR_HOME: join(home, "state"),
			PULSAR_INSTALL_ROOT: join(home, "install"),
			PULSAR_NO_SCAN: "1",
		});

		// Default list shows built-in web and mesh enabled.
		const ls0 = await runCli(env, ["plugin", "list", "--json"]);
		expect(ls0.code).toBe(0);
		const parsed0 = JSON.parse(ls0.out) as {
			items: Array<{ id: string; enabled: boolean }>;
		};
		expect(parsed0.items.find((x) => x.id === "web")?.enabled).toBe(true);
		expect(parsed0.items.find((x) => x.id === "mesh")?.enabled).toBe(true);

		// Install local plugin (tests module-hook resolution of `pulsar/plugin`!).
		const inst = await runCli(env, ["plugin", "install", fixture]);
		expect([inst.code, inst.err]).toEqual([0, ""]);
		expect(inst.out).toContain("hello-ext");

		// Run custom command directly and via namespaced `<id>:<cmd>`.
		const g1 = await runCli(env, ["greet", "pulsar"]);
		expect([g1.code, g1.out.trim()]).toEqual([0, "hi pulsar"]);
		const g2 = await runCli(env, ["hello-ext:greet", "mesh"]);
		expect([g2.code, g2.out.trim()]).toEqual([0, "hi mesh"]);

		// Refuses uninstall of built-in plugins.
		const badRm = await runCli(env, ["plugin", "uninstall", "web"]);
		expect(badRm.code).not.toBe(0);
		expect(badRm.err).toContain("disable");

		// Disabling web blocks `pulsar ui` with clear hint.
		expect((await runCli(env, ["plugin", "disable", "web"])).code).toBe(0);
		const uiOff = await runCli(env, ["ui"]);
		expect(uiOff.code).toBe(1);
		expect(uiOff.err).toContain("pulsar plugin enable web");

		// Disabling mesh still keeps `pulsar mesh status` and `pulsar mesh --help` reachable!
		expect((await runCli(env, ["plugin", "disable", "mesh"])).code).toBe(0);
		const meshStatus = await runCli(env, ["mesh", "status"]);
		expect(meshStatus.code).toBe(0);
		const meshList = await runCli(env, ["mesh", "list"]);
		expect(meshList.code).toBe(1);
		expect(meshList.err).toContain("mesh");

		// Uninstall local plugin.
		const rm = await runCli(env, ["plugin", "uninstall", "hello-ext"]);
		expect(rm.code).toBe(0);
		const gone = await runCli(env, ["greet"]);
		expect(gone.code).toBe(1);
		expect(gone.err).toContain('unknown command "greet"');
	}, 60_000);
});
