import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonLock } from "../src/daemon-lock.ts";
import { socketFileBase, socketPathFor } from "../src/paths.ts";
import { killTree } from "../src/win-command.ts";
import { builtCli, childEnv } from "./helpers.ts";

const root = join(import.meta.dir, ".."),
	cli = join(root, "dist", "cli.js"),
	node = execFileSync("node", ["-p", "process.execPath"], {
		encoding: "utf8",
	}).trim(),
	cliEnv = (home: string, extra: Record<string, string> = {}) =>
		childEnv({
			HOME: home,
			PULSAR_HOME: join(home, ".pulsar-state"),
			PULSAR_INSTALL_ROOT: join(home, ".pulsar-install"),
			PULSAR_NO_MESH: "1",
			PULSAR_NO_SCAN: "1",
			...extra,
		}),
	run = (
		home: string,
		args: string[],
		extra: Record<string, string> = {},
		entry = cli,
	) => {
		const r = spawnSync(node, [entry, ...args], {
			encoding: "utf8",
			env: cliEnv(home, extra),
			timeout: 60_000,
		});
		return { code: r.status, out: `${r.stdout}${r.stderr}` };
	},
	runAsync = (home: string, args: string[]) =>
		new Promise<string>((resolve) => {
			const child = spawn(node, [cli, ...args], {
				env: cliEnv(home),
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 60_000,
			});
			let out = "";
			child.stdout.on("data", (c) => {
				out += c;
			});
			child.stderr.on("data", (c) => {
				out += c;
			});
			child.on("close", () => resolve(out));
		}),
	homes: string[] = [],
	mkHome = () => {
		const h = mkdtempSync(join(tmpdir(), "pulsar-home-"));
		homes.push(h);
		return h;
	};
function fakeHome() {
	const h = mkHome();
	for (const d of [".cursor", ".gemini", ".copilot"]) mkdirSync(join(h, d));
	mkdirSync(join(h, ".config", "opencode"), { recursive: true });
	writeFileSync(
		join(h, ".config", "opencode", "opencode.jsonc"),
		'{\n  // keep comment\n  "mcp": {\n    "servers": {\n      "other": { "type": "local", "command": ["x"] }\n    }\n  }\n}\n',
	);
	writeFileSync(
		join(h, ".copilot", "mcp-config.json"),
		'{ "theme": "dark" }\n',
	);
	return h;
}
/** Lets the next command start a daemon at once, not after the gap between two starts. */
const forgetLastStart = (home: string) =>
	utimesSync(
		`${socketFileBase(socketPathFor(join(home, ".pulsar-state")))}.spawn`,
		0,
		0,
	);
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

afterAll(async () => {
	await Promise.all(
		homes.map(async (home) => {
			for (let i = 0; i < 10; i++) {
				await runAsync(home, ["stop"]);
				await new Promise((r) => setTimeout(r, 200));
				if (/not running/.test(await runAsync(home, ["status"]))) break;
			}
			if (process.platform === "win32") {
				const pid = await new DaemonLock(
					socketPathFor(join(home, ".pulsar-state")),
				).holder();
				if (pid) killTree(pid, "SIGKILL");
			} else spawnSync("pkill", ["-f", home]);
			for (let i = 0; i < 5; i++) {
				try {
					rmSync(home, { recursive: true, force: true });
					break;
				} catch {
					await new Promise((r) => setTimeout(r, 250));
				}
			}
		}),
	);
}, 60_000);
beforeAll(() => builtCli());

describe("pulsar setup", () => {
	test("--dry-run, flags, apply, drift repair & uninstall", () => {
		const home = fakeHome(),
			cpBefore = readFileSync(
				join(home, ".copilot", "mcp-config.json"),
				"utf8",
			),
			ocBefore = readFileSync(
				join(home, ".config", "opencode", "opencode.jsonc"),
				"utf8",
			),
			dry = run(home, [
				"setup",
				"--dry-run",
				"--client",
				"cursor,copilot,opencode",
			]);
		expect([
			dry.code,
			dry.out.includes("--dry-run: nothing changed"),
			readFileSync(join(home, ".copilot", "mcp-config.json"), "utf8"),
			existsSync(join(home, ".cursor", "mcp.json")),
			run(home, ["setup", "--dry-run", "--client", "cursor"]).out.includes(
				"ask whether to turn on the agent mesh",
			),
			run(home, [
				"setup",
				"--dry-run",
				"--yes",
				"--client",
				"cursor",
			]).out.includes("[mesh]"),
			run(home, ["setup", "--client", "cursor"]).code,
			run(mkHome(), [
				"setup",
				"--yes",
				"--mesh",
				"--client",
				"cursor",
			]).out.includes("PULSAR_NO_MESH is set"),
		]).toEqual([0, true, cpBefore, false, true, false, 1, true]);

		const apply = run(home, [
			"setup",
			"--yes",
			"--client",
			"cursor,copilot,opencode",
		]);
		expect([
			/✓ \[cursor\] +MCP server\n/.test(apply.out),
			/✓ \[opencode\] +MCP server · 5 skills\n/.test(apply.out),
			readJson(join(home, ".cursor", "mcp.json")).mcpServers.pulsar.args[1],
			readFileSync(
				join(home, ".config", "opencode", "opencode.jsonc"),
				"utf8",
			).includes("// keep comment"),
			existsSync(
				join(home, ".config", "opencode", "skills", "pulsar", "SKILL.md"),
			),
			readdirSync(join(home, ".copilot")).some((f) =>
				f.startsWith("mcp-config.json.bak-pulsar-"),
			),
		]).toEqual([true, true, "mcp", true, true, true]);

		expect(
			run(home, ["setup", "--client", "cursor,copilot,opencode"]).out,
		).toMatch(/✓ Up to date · \d+ items/);
		writeFileSync(
			join(home, ".cursor", "mcp.json"),
			JSON.stringify({ mcpServers: { pulsar: { command: "stale" } } }),
		);
		expect([
			run(home, ["setup", "--client", "cursor,copilot,opencode"]).code,
			run(home, [
				"setup",
				"--yes",
				"--client",
				"cursor,copilot,opencode",
			]).out.includes("[cursor]"),
			run(home, ["setup", "--uninstall", "--yes"]).code,
		]).toEqual([1, true, 0]);
		expect(readJson(join(home, ".copilot", "mcp-config.json"))).toEqual(
			JSON.parse(cpBefore),
		);
		expect([
			readFileSync(
				join(home, ".config", "opencode", "opencode.jsonc"),
				"utf8",
			).replace(/\s/g, ""),
			readJson(join(home, ".cursor", "mcp.json")).mcpServers?.pulsar,
			existsSync(join(home, ".pulsar-install")),
		]).toEqual([ocBefore.replace(/\s/g, ""), undefined, false]);
	}, 90_000);

	test("rebuild restart, Antigravity & Claude hooks", async () => {
		const h5 = fakeHome(),
			pkg = join(h5, "pkg"),
			instCli = join(h5, ".pulsar-install", "current", "dist", "cli.js");
		for (const entry of ["package.json", "dist", "skills"])
			cpSync(join(root, entry), join(pkg, entry), { recursive: true });
		try {
			expect(
				run(
					h5,
					["setup", "--yes", "--client", "cursor"],
					{},
					join(pkg, "dist", "cli.js"),
				).code,
			).toBe(0);
			run(h5, ["ls"], {}, instCli);
			const p1 = JSON.parse(run(h5, ["status"], {}, instCli).out).pid;
			writeFileSync(
				join(pkg, "dist", "cli.js"),
				`${readFileSync(join(pkg, "dist", "cli.js"), "utf8")}\n// rebuilt\n`,
			);
			expect(
				run(
					h5,
					["setup", "--yes", "--client", "cursor"],
					{},
					join(pkg, "dist", "cli.js"),
				).out,
			).toContain("Restarted the pulsar daemon");
			const p2 = JSON.parse(run(h5, ["status"], {}, instCli).out).pid;
			expect(p2 > 0 && p2 !== p1).toBe(true);
		} finally {
			run(h5, ["stop"], {}, instCli);
		}

		const agy = fakeHome(),
			cfg = join(agy, ".gemini", "config"),
			hooksFile = join(cfg, "hooks.json"),
			settingsFile = join(agy, ".gemini", "antigravity-cli", "settings.json");
		mkdirSync(join(cfg, "rules"), { recursive: true });
		mkdirSync(join(agy, ".gemini", "antigravity-cli"));
		writeFileSync(
			hooksFile,
			JSON.stringify({
				"pulsar-native-wake": {
					SessionStart: [{ type: "command", command: "user-start" }],
				},
				"pulsar-approvals": {
					PreToolUse: [
						{
							matcher: "*",
							hooks: [
								{
									type: "command",
									command:
										"node /old/cli.js hook antigravity-permission --timeout 86400",
									timeout: 86400,
								},
							],
						},
					],
				},
			}),
		);
		expect(run(agy, ["doctor"]).out).toContain(
			"legacy pulsar-approvals PreToolUse hook blocks CLI permission prompts",
		);
		writeFileSync(
			settingsFile,
			JSON.stringify({ permissions: { allow: ["command(git)"] } }),
		);
		writeFileSync(
			join(cfg, "rules", "pulsar-wake.md"),
			(await import("../src/harnesses/antigravity-setup.ts"))
				.PREVIOUS_WAKE_RULES[0],
		);
		const install = {
			PULSAR_INSTALL_ROOT: join(agy, "install path with 'quote"),
		};
		forgetLastStart(agy);
		expect(
			run(
				agy,
				["setup", "--yes", "--client", "antigravity", "--no-mcp"],
				install,
			).code,
		).toBe(0);
		expect(readJson(settingsFile).permissions.allow).toEqual([
			"command(git)",
			"command(pulsar wake)",
		]);
		const cfgHooks = readJson(hooksFile);
		expect(cfgHooks["pulsar-approvals"]).toBeUndefined();
		expect(cfgHooks["pulsar-native-wake"].PreInvocation[0].command).toContain(
			"install path with '\\''quote",
		);
		const hk = spawnSync(
			process.platform === "win32" ? "sh" : "/bin/sh",
			["-c", cfgHooks["pulsar-native-wake"].SessionStart[1].command],
			{
				input: '{"hookEventName":"PreInvocation","conversationId":"none"}',
				env: cliEnv(agy, install),
				encoding: "utf8",
				timeout: 5000,
			},
		);
		expect([
			hk.status,
			JSON.parse(hk.stdout),
			run(agy, ["setup", "--uninstall", "--yes"], install).code,
			readJson(settingsFile).permissions.allow,
		]).toEqual([0, {}, 0, ["command(git)"]]);

		const claudeHome = mkHome(),
			clSettings = join(claudeHome, ".claude", "settings.json");
		mkdirSync(join(claudeHome, ".claude"));
		const ours = () =>
			(
				(
					readJson(clSettings) as {
						hooks?: Record<string, { hooks: { command: string }[] }[]>;
					}
				).hooks?.PermissionRequest ?? []
			).filter((g) =>
				g.hooks.some((h) => h.command.includes(" hook claude-permission")),
			);
		writeFileSync(clSettings, JSON.stringify({ theme: "dark" }));
		expect(
			run(claudeHome, ["setup", "--yes", "--client", "claude", "--no-mcp"], {
				PULSAR_DEV_IDENTITY: "dev@example.com",
				PULSAR_HTTP_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
			}).code,
		).toBe(0);
		expect([
			ours().length,
			run(claudeHome, ["doctor"]).out.includes(
				"hook installed, but the agent mesh is off",
			),
			run(claudeHome, ["mesh", "off"]).out.includes(
				"removed the approvals hook",
			),
			ours().length,
			run(mkHome(), ["mesh"]).out.includes("mesh off · `pulsar mesh on`"),
		]).toEqual([1, true, true, 0, true]);
	}, 90_000);

	test("--no-approvals forgets the hook undo, doctor lists Kiro & uninstall survives bad Claude settings", () => {
		const port = () => ({
				PULSAR_HTTP_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
			}),
			claudeHome = mkHome(),
			claude = (...more: string[]) =>
				run(
					claudeHome,
					["setup", "--yes", "--client", "claude", "--no-mcp", ...more],
					{ PULSAR_DEV_IDENTITY: "dev@example.com", ...port() },
				).code,
			undoes = () =>
				run(claudeHome, ["setup", "--uninstall", "--dry-run"]).out.includes(
					"the PermissionRequest hook",
				);
		mkdirSync(join(claudeHome, ".claude"));
		writeFileSync(
			join(claudeHome, ".claude", "settings.json"),
			JSON.stringify({ theme: "dark" }),
		);
		expect([claude(), undoes(), claude("--no-approvals"), undoes()]).toEqual([
			0,
			true,
			0,
			false,
		]);

		const kiro = mkHome();
		mkdirSync(join(kiro, ".kiro"));
		expect(run(kiro, ["setup", "--yes", "--client", "kiro"], port()).code).toBe(
			0,
		);
		expect(run(kiro, ["doctor"], port()).out).toContain(
			"agents configured: Kiro CLI",
		);
		const dev = { ...port(), PULSAR_DEV_IDENTITY: "dev@example.com" };
		expect(run(kiro, ["doctor"], dev).out.match(/dev mode for/g)).toHaveLength(
			1,
		);

		const broken = fakeHome();
		expect(
			run(broken, ["setup", "--yes", "--client", "cursor"], port()).code,
		).toBe(0);
		mkdirSync(join(broken, ".claude"));
		writeFileSync(join(broken, ".claude", "settings.json"), "{ broken");
		const gone = run(broken, ["setup", "--uninstall", "--yes"], port());
		expect([
			gone.code,
			gone.out.includes("Invalid JSON"),
			readJson(join(broken, ".cursor", "mcp.json")).mcpServers?.pulsar,
			existsSync(join(broken, ".pulsar-install")),
		]).toEqual([0, true, undefined, false]);
	}, 120_000);
});
