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
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DaemonLock } from "../src/daemon-lock.ts";
import { socketPathFor } from "../src/paths.ts";
import { currentBuild } from "../src/setup/build.ts";
import { shimPath } from "../src/setup/shim.ts";
import { killTree } from "../src/win-command.ts";
import { platformCommand } from "../src/win-command-sync.ts";
import { builtCli, childEnv } from "./helpers.ts";

const root = join(import.meta.dir, "..");
const cli = join(root, "dist", "cli.js");
// Absolute node path: the child gets a bare PATH so real harness CLIs are not found.
const node = execFileSync("node", ["-p", "process.execPath"], {
	encoding: "utf8",
}).trim();

/** Runs the built CLI with a fake HOME, so real agent configs are never touched. */
function run(
	home: string,
	args: string[],
	extraEnv: Record<string, string> = {},
	entry = cli,
) {
	const r = spawnSync(node, [entry, ...args], {
		encoding: "utf8",
		env: cliEnv(home, extraEnv),
		timeout: 60_000,
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function cliEnv(home: string, extraEnv: Record<string, string> = {}) {
	return childEnv({
		HOME: home,
		PULSAR_HOME: join(home, ".pulsar-state"),
		PULSAR_INSTALL_ROOT: join(home, ".pulsar-install"),
		// Never reach the real launchctl, systemctl or Tailscale.
		PULSAR_NO_MESH: "1",
		// A daemon setup starts must not scan (and message) real sessions.
		PULSAR_NO_SCAN: "1",
		...extraEnv,
	});
}

/** `run` without blocking, so the homes can be cleaned up side by side. */
function runAsync(home: string, args: string[]): Promise<string> {
	return new Promise((resolve) => {
		const child = spawn(node, [cli, ...args], {
			env: cliEnv(home),
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 60_000,
		});
		let out = "";
		child.stdout.on("data", (c) => (out += c));
		child.stderr.on("data", (c) => (out += c));
		child.on("close", () => resolve(out));
	});
}

const homes: string[] = [];

function fakeHome() {
	const home = mkdtempSync(join(tmpdir(), "pulsar-home-"));
	homes.push(home);
	mkdirSync(join(home, ".cursor"));
	mkdirSync(join(home, ".gemini"));
	mkdirSync(join(home, ".copilot"));
	mkdirSync(join(home, ".config", "opencode"), { recursive: true });
	writeFileSync(
		join(home, ".config", "opencode", "opencode.jsonc"),
		'{\n  // keep this comment\n  "mcp": {\n    "servers": {\n      "other": { "type": "local", "command": ["x"] }\n    }\n  }\n}\n',
	);
	writeFileSync(
		join(home, ".copilot", "mcp-config.json"),
		'{ "theme": "dark" }\n',
	);
	return home;
}

// Setup starts a daemon in each fake home (detached, so it may still be
// coming up): stop it until none answers, then remove the home.
// The homes are independent, so they are cleaned up side by side.
afterAll(async () => {
	await Promise.all(
		homes.map(async (home) => {
			for (let i = 0; i < 10; i++) {
				await runAsync(home, ["stop"]);
				await new Promise((r) => setTimeout(r, 200));
				if (/not running/.test(await runAsync(home, ["status"]))) break;
			}
			// A daemon that came up after the last check: anything running from
			// this temp home is ours.
			await new Promise((r) => setTimeout(r, 500));
			if (process.platform === "win32") {
				const pid = await new DaemonLock(
					socketPathFor(join(home, ".pulsar-state")),
				).holder();
				if (pid) killTree(pid, "SIGKILL");
			} else {
				spawnSync("pkill", ["-f", home]);
			}
			for (let attempt = 0; attempt < 5; attempt++) {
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

beforeAll(() => {
	// Never test an old build (a checkout that moved since the last build).
	builtCli();
});

describe("pulsar setup", () => {
	test("--dry-run changes nothing", () => {
		const home = fakeHome();
		const before = readFileSync(
			join(home, ".copilot", "mcp-config.json"),
			"utf8",
		);
		const r = run(home, [
			"setup",
			"--dry-run",
			"--client",
			"cursor,copilot,opencode",
		]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("--dry-run: nothing changed");
		expect(
			readFileSync(join(home, ".copilot", "mcp-config.json"), "utf8"),
		).toBe(before);
		expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
	});

	test("setup and uninstall use the same harness profiles when the shell changes", () => {
		const home = fakeHome();
		const bin = join(home, "bin");
		mkdirSync(bin);
		const log = join(home, "commands");
		for (const cli of ["pi", "omp", "codex", "claude"]) {
			writeFileSync(
				join(bin, cli),
				[
					"#!/bin/sh",
					'printf "%s|%s|%s|%s|%s|%s\\n" "$0" "$*" "$OMP_PROFILE" "$PI_CODING_AGENT_DIR" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" >> "$HOME/commands"',
				].join("\n"),
				{ mode: 0o755 },
			);
		}
		const env = {
			PATH:
				process.platform === "win32"
					? `${bin}${delimiter}${process.env.PATH ?? ""}`
					: `${bin}:/usr/bin:/bin`,
			OMP_PROFILE: "audit",
			PI_CODING_AGENT_DIR: join(home, "pi"),
			CODEX_HOME: join(home, "codex"),
			CLAUDE_CONFIG_DIR: join(home, "claude"),
			OPENCODE_CONFIG: join(home, "alt", "opencode.jsonc"),
		};
		const r = run(
			home,
			["setup", "--yes", "--client", "omp,pi,claude,codex,opencode"],
			env,
		);
		expect(r.code).toBe(0);
		const mcp = join(home, ".omp", "profiles", "audit", "agent", "mcp.json");
		expect(
			JSON.parse(readFileSync(mcp, "utf8")).mcpServers.pulsar,
		).toBeDefined();
		expect(readFileSync(env.OPENCODE_CONFIG, "utf8")).toContain("pulsar");
		expect(
			existsSync(join(env.CLAUDE_CONFIG_DIR, "skills", "pulsar", "SKILL.md")),
		).toBe(true);
		expect(
			existsSync(join(env.CODEX_HOME, "skills", "pulsar", "SKILL.md")),
		).toBe(true);
		expect(
			run(home, ["setup", "--uninstall", "--yes"], {
				PATH: env.PATH,
				OMP_PROFILE: "other",
			}).code,
		).toBe(0);
		expect(
			JSON.parse(readFileSync(mcp, "utf8")).mcpServers?.pulsar,
		).toBeUndefined();
		const lines = readFileSync(log, "utf8").trim().split(/\r?\n/);
		expect(
			lines
				.find((x) => /[\\/]omp\|plugin uninstall pulsar\|/.test(x))
				?.split("|")[2],
		).toBe("audit");
		expect(lines.find((x) => /[\\/]pi\|remove /.test(x))?.split("|")[3]).toBe(
			env.PI_CODING_AGENT_DIR,
		);
		expect(
			lines.find((x) => /[\\/]codex\|mcp remove/.test(x))?.split("|")[4],
		).toBe(env.CODEX_HOME);
		expect(
			lines.find((x) => /[\\/]claude\|mcp remove/.test(x))?.split("|")[5],
		).toBe(env.CLAUDE_CONFIG_DIR);
	}, 60_000);
	test("the mesh is not part of setup unless asked for: --dry-run shows the question, --mesh plans it", () => {
		const home = fakeHome();
		// --dry-run returns before anything runs, so no real launchctl or tailscale.
		const r = run(home, ["setup", "--dry-run", "--client", "cursor"]);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/\[mesh\] +ask whether to turn on the agent mesh/);
		expect(r.out).not.toContain("[claude-approvals]");
		const yes = run(home, [
			"setup",
			"--dry-run",
			"--yes",
			"--client",
			"cursor",
		]);
		expect(yes.out).not.toContain("[mesh]");
		const mesh = run(home, [
			"setup",
			"--dry-run",
			"--mesh",
			"--client",
			"cursor",
		]);
		expect(mesh.out).toMatch(/\[mesh\] +turn on the agent mesh/);
		// Mesh options need --mesh.
		const cert = run(home, [
			"setup",
			"--dry-run",
			"--client",
			"cursor",
			"--cert",
			"a",
			"--key",
			"b",
		]);
		expect(cert.code).toBe(1);
		expect(cert.out).toContain("--cert is a mesh option: add --mesh");
	});

	test("no agents to configure (--client none, or none found): only the command, and the mesh question", () => {
		const bare = mkdtempSync(join(tmpdir(), "pulsar-home-"));
		homes.push(bare);
		const r = run(bare, ["setup", "--dry-run", "--client", "none"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("Agents  none (only the `pulsar` command)");
		const none = run(bare, ["setup", "--dry-run"]);
		expect(none.code).toBe(0);
		expect(none.out).toContain(
			"Agents  none (only the `pulsar` command; supported:",
		);
		expect(none.out).toMatch(/\[mesh\] +ask whether to turn on the agent mesh/);
	});

	test("--yes --mesh applies the agent configs, then runs `pulsar mesh on`", () => {
		const home = fakeHome();
		// PULSAR_NO_MESH (set by run) stops `mesh on` before Tailscale or the service manager.
		const r = run(home, ["setup", "--yes", "--mesh", "--client", "cursor"]);
		expect(r.out).toContain("✓ [cursor]");
		expect(r.out).toContain("PULSAR_NO_MESH is set");
		expect(r.code).toBe(1);
	}, 60_000);

	test("without a terminal it asks for --yes", () => {
		const home = fakeHome();
		const r = run(home, ["setup", "--client", "cursor"]);
		expect(r.code).toBe(1);
		expect(r.out).toContain("--yes");
	});

	test("applies, is idempotent, and uninstalls cleanly", () => {
		const home = fakeHome();
		const copilotBefore = readFileSync(
			join(home, ".copilot", "mcp-config.json"),
			"utf8",
		);
		const opencodeBefore = readFileSync(
			join(home, ".config", "opencode", "opencode.jsonc"),
			"utf8",
		);

		const r = run(home, [
			"setup",
			"--yes",
			"--client",
			"cursor,copilot,opencode",
		]);
		// One result row per agent, not one per file.
		expect(r.out).toMatch(/✓ \[cursor\] +MCP server\n/);
		expect(r.out).toMatch(/✓ \[opencode\] +MCP server · 5 skills\n/);
		expect(r.out).not.toContain("set mcpServers.pulsar");
		// The mesh stays off and setup says how to turn it on.
		expect(r.out).toContain("Mesh  off · `pulsar mesh on`");
		expect(existsSync(join(home, ".pulsar-state", "settings.json"))).toBe(
			false,
		);

		const cursor = JSON.parse(
			readFileSync(join(home, ".cursor", "mcp.json"), "utf8"),
		);
		expect(cursor.mcpServers.pulsar.args[1]).toBe("mcp");
		expect(existsSync(cursor.mcpServers.pulsar.args[0])).toBe(true);

		const copilot = JSON.parse(
			readFileSync(join(home, ".copilot", "mcp-config.json"), "utf8"),
		);
		expect(copilot.theme).toBe("dark");
		expect(copilot.mcpServers.pulsar.command).toBeTruthy();

		const opencode = readFileSync(
			join(home, ".config", "opencode", "opencode.jsonc"),
			"utf8",
		);
		expect(opencode).toContain("// keep this comment");
		expect(opencode).toContain('"pulsar"');
		expect(opencode).toContain('"other"');
		expect(
			existsSync(
				join(home, ".config", "opencode", "skills", "pulsar", "SKILL.md"),
			),
		).toBe(true);
		expect(
			existsSync(
				join(
					home,
					".config",
					"opencode",
					"skills",
					"pulsar-handoff",
					"SKILL.md",
				),
			),
		).toBe(true);
		expect(
			readdirSync(join(home, ".copilot")).some((f) =>
				f.startsWith("mcp-config.json.bak-pulsar-"),
			),
		).toBe(true);

		const backups = () =>
			[".copilot", ".cursor", join(".config", "opencode")].flatMap((d) =>
				readdirSync(join(home, d)).filter((f) => f.includes(".bak-pulsar-")),
			);
		const before = backups();
		const undoCount = () =>
			JSON.parse(
				readFileSync(join(home, ".pulsar-state", "setup.json"), "utf8"),
			).undo.length;
		const recorded = undoCount();
		// An existing install that is up to date: nothing to apply, so no prompt
		// even without --yes or a terminal, no rewrites, no new backups.
		const again = run(home, ["setup", "--client", "cursor,copilot,opencode"]);
		expect(again.code).toBe(0);
		expect(again.out).toContain(" · up to date");
		expect(again.out).toMatch(/✓ Up to date · \d+ items/);
		expect(again.out).not.toContain("Run again with --yes");
		expect(again.out).not.toContain("[copilot]");
		expect(again.out).not.toContain("Turn on the agent mesh?");
		// Nothing changed: no next steps, no mesh hint.
		expect(again.out).not.toContain("Next  ");
		expect(backups()).toEqual(before);
		// Every undo entry stays recorded.
		expect(undoCount()).toBe(recorded);

		// Drift: only the broken entry is listed (out of date), and it is repaired.
		const cursorFile = join(home, ".cursor", "mcp.json");
		writeFileSync(
			cursorFile,
			JSON.stringify({ mcpServers: { pulsar: { command: "stale" } } }),
		);
		const drift = run(home, ["setup", "--client", "cursor,copilot,opencode"]);
		expect(drift.code).toBe(1);
		expect(drift.out).toMatch(/\[cursor\] +MCP server +repair\n/);
		expect(drift.out).not.toContain("[copilot]");
		// Without a terminal even a repair needs --yes.
		expect(drift.out).toContain("Run again with --yes");
		// --dry-run is the audit view: every file.
		expect(
			run(home, ["setup", "--dry-run", "--client", "cursor,copilot,opencode"])
				.out,
		).toMatch(/- \[cursor\] set mcpServers\.pulsar in .* \(out of date\)/);
		const repaired = run(home, [
			"setup",
			"--yes",
			"--client",
			"cursor,copilot,opencode",
		]);
		expect(repaired.out).toMatch(/✓ \[cursor\] +MCP server/);
		expect(repaired.out).not.toContain("[copilot]");
		expect(
			JSON.parse(readFileSync(cursorFile, "utf8")).mcpServers.pulsar.command,
		).toBe(cursor.mcpServers.pulsar.command);
		expect(undoCount()).toBe(recorded);
		expect(
			JSON.parse(
				readFileSync(join(home, ".copilot", "mcp-config.json"), "utf8"),
			).mcpServers.pulsar,
		).toBeTruthy();

		const un = run(home, ["setup", "--uninstall", "--yes"]);
		expect(un.code).toBe(0);
		expect(
			JSON.parse(
				readFileSync(join(home, ".copilot", "mcp-config.json"), "utf8"),
			),
		).toEqual(JSON.parse(copilotBefore));
		expect(
			readFileSync(
				join(home, ".config", "opencode", "opencode.jsonc"),
				"utf8",
			).replace(/\s/g, ""),
		).toBe(opencodeBefore.replace(/\s/g, ""));
		expect(
			JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"))
				.mcpServers?.pulsar,
		).toBeUndefined();
		expect(
			existsSync(join(home, ".config", "opencode", "skills", "pulsar")),
		).toBe(false);
		expect(
			existsSync(join(home, ".config", "opencode", "skills", "pulsar-handoff")),
		).toBe(false);
		expect(existsSync(join(home, ".pulsar-install"))).toBe(false);
	}, 60_000);

	test("puts a `pulsar` command in ~/.local/bin, says how to reach it, and uninstall removes it", () => {
		const home = fakeHome();
		const shim = shimPath(home);
		const r = run(home, ["setup", "--yes", "--client", "cursor"]);
		expect(r.out).toMatch(/✓ \[pulsar\] +build · `pulsar` command/);
		// PATH here is /usr/bin:/bin: setup says what to add, once.
		expect(r.out.match(/is not on PATH/g)?.length).toBe(1);
		expect(r.out).toContain('export PATH="$HOME/.local/bin:$PATH"');
		const cmd = platformCommand(shim, ["--version"]);
		const v = spawnSync(cmd.cmd, cmd.args, {
			encoding: "utf8",
			env: childEnv({ HOME: home }),
			...(cmd.windowsVerbatimArguments
				? { windowsVerbatimArguments: true }
				: {}),
		});
		expect(v.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
		// Doctor flags the PATH, then is happy once it's there.
		const bin = join(home, ".local", "bin");
		expect(run(home, ["doctor"]).out).toContain(
			`✗ ${join("~", ".local", "bin")} is not on PATH here`,
		);
		expect(
			run(home, ["doctor"], {
				PATH:
					process.platform === "win32"
						? `${bin}${delimiter}${process.env.PATH ?? ""}`
						: `${bin}:/usr/bin:/bin`,
			}).out,
		).toContain(
			`✓ \`pulsar\` command: ${join("~", ".local", "bin", process.platform === "win32" ? "pulsar.cmd" : "pulsar")}`,
		);
		const un = run(home, ["setup", "--uninstall", "--yes"]);
		expect(un.code).toBe(0);
		expect(existsSync(shim)).toBe(false);
	}, 60_000);

	test("an upgrade keeps the version agents still run, the copy setup runs from, and the newest builds", () => {
		const home = fakeHome();
		const install = join(home, ".pulsar-install");
		const day = 24 * 60 * 60;
		const now = Date.now() / 1000;
		// Twelve old builds a day apart (10 to 21 days old), and the one
		// `current` points at, older still.
		const old = Array.from({ length: 12 }, (_, i) => `1.0.${i}`);
		for (const [i, v] of [...old, "1.5.0"].entries()) {
			mkdirSync(join(install, v, "dist"), { recursive: true });
			writeFileSync(join(install, v, "dist", "cli.js"), "// previous CLI");
			const at = now - (10 + i) * day;
			utimesSync(join(install, v), at, at);
		}
		symlinkSync("1.5.0", join(install, "current"));
		// Setup run from an installed copy (a hand-deployed build).
		const self = join(install, "2.0.0-abc1234");
		for (const entry of ["package.json", "dist", "skills"])
			cpSync(join(root, entry), join(self, entry), { recursive: true });
		const r = run(
			home,
			["setup", "--yes", "--client", "cursor"],
			{},
			join(self, "dist", "cli.js"),
		);
		expect(r.code).toBe(0);
		const version = currentBuild(install);
		// The newest ten: this version, the copy setup ran from, and the
		// eight newest old builds (the daemon serves their app files to pages
		// still on them); the four oldest go.
		expect(readdirSync(install).sort()).toEqual(
			["1.5.0", "2.0.0-abc1234", version, "current", ...old.slice(0, 8)].sort(),
		);
		expect(existsSync(join(self, "dist", "cli.js"))).toBe(true);
		run(home, ["setup", "--uninstall", "--yes"]);
	}, 60_000);

	test("a same-version rebuild restarts an on-demand daemon on the new build", () => {
		const home = fakeHome();
		// Setup run from a copy we can rebuild: same version, different bytes.
		const pkg = join(home, "pkg");
		for (const entry of ["package.json", "dist", "skills"])
			cpSync(join(root, entry), join(pkg, entry), { recursive: true });
		const setup = () =>
			run(
				home,
				["setup", "--yes", "--client", "cursor"],
				{},
				join(pkg, "dist", "cli.js"),
			);
		const installed = join(
			home,
			".pulsar-install",
			"current",
			"dist",
			"cli.js",
		);
		const daemonPid = () => {
			const r = run(home, ["status"], {}, installed);
			return r.code === 0 ? (JSON.parse(r.out) as { pid: number }).pid : null;
		};
		try {
			expect(setup().code).toBe(0);
			// An on-demand daemon started just now: within the client's spawn gap.
			run(home, ["ls"], {}, installed);
			const before = daemonPid();
			expect(before).toBeGreaterThan(0);
			// Unchanged build: the daemon is left alone.
			expect(setup().out).not.toContain("Restarted the pulsar daemon");
			expect(daemonPid()).toBe(before);
			writeFileSync(
				join(pkg, "dist", "cli.js"),
				`${readFileSync(join(pkg, "dist", "cli.js"), "utf8")}\n// rebuilt\n`,
			);
			const rebuilt = setup();
			expect(rebuilt.out).toContain("Restarted the pulsar daemon on the new");
			expect(rebuilt.out).not.toContain("did not start");
			const after = daemonPid();
			expect(after).toBeGreaterThan(0);
			expect(after).not.toBe(before);
		} finally {
			run(home, ["stop"], {}, installed);
		}
	}, 90_000);

	test("leaves a `pulsar` command it didn't write alone", () => {
		const home = fakeHome();
		const shim = shimPath(home);
		mkdirSync(join(home, ".local", "bin"), { recursive: true });
		writeFileSync(shim, "#!/bin/sh\necho mine\n");
		const r = run(home, ["setup", "--yes", "--client", "cursor"]);
		expect(r.out).toContain("✗ [pulsar]");
		expect(r.out).toContain("not Pulsar's");
		run(home, ["setup", "--uninstall", "--yes"]);
		expect(readFileSync(shim, "utf8")).toContain("echo mine");
	}, 60_000);

	test("--skills-dir writes one shared skill and --no-mcp skips MCP entries", () => {
		const home = fakeHome();
		const r = run(home, [
			"setup",
			"--yes",
			"--client",
			"cursor,opencode",
			"--no-mcp",
			"--skills-dir",
			join(home, "shared-skills"),
		]);
		expect(r.code).toBe(0);
		expect(existsSync(join(home, "shared-skills", "pulsar", "SKILL.md"))).toBe(
			true,
		);
		expect(
			existsSync(join(home, "shared-skills", "pulsar-handoff", "SKILL.md")),
		).toBe(true);
		expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
		expect(
			existsSync(join(home, ".config", "opencode", "skills", "pulsar")),
		).toBe(false);
	}, 60_000);
});

describe("setup checks", () => {
	test("every check is true after its action applies, and a second apply writes nothing", () => {
		const home = fakeHome();
		const script = `
			const { readdirSync, readFileSync, statSync } = await import("node:fs");
			const { join } = await import("node:path");
			const root = ${JSON.stringify(root)};
			await (await import(join(root, "src/setup/jsonc.ts"))).loadJsonc();
			const { CLIENTS } = await import(join(root, "src/harnesses/index.ts"));
			const { isCurrent } = await import(join(root, "src/setup/actions.ts"));
			const installDir = join(process.env.PULSAR_INSTALL_ROOT, "current");
			const ctx = {
				node: process.execPath,
				installDir,
				cli: join(installDir, "dist", "cli.js"),
				skillsRoot: join(root, "skills"),
				skills: ["pulsar", "pulsar-handoff"],
				mcp: true,
				skillsDir: null,
			};
			const snapshot = () => {
				const out = {};
				const walk = (dir) => {
					for (const name of readdirSync(dir)) {
						const path = join(dir, name);
						if (statSync(path).isDirectory()) walk(path);
						else out[path] = readFileSync(path, "utf8");
					}
				};
				walk(process.env.HOME);
				return out;
			};
			const results = [];
			const applied = [];
			for (const c of CLIENTS)
				for (const a of c.plan(ctx)) {
					if (!a.check) continue;
					try {
						a.apply();
					} catch {
						continue; // needs a real harness CLI
					}
					applied.push(a);
					results.push({ action: a.client + ": " + a.describe, current: isCurrent(a) });
				}
			const before = snapshot();
			for (const a of applied) a.apply();
			const after = snapshot();
			console.log(JSON.stringify({ results, same: JSON.stringify(before) === JSON.stringify(after) }));
		`;
		const r = spawnSync(process.execPath, ["-e", script], {
			encoding: "utf8",
			env: cliEnv(home),
			timeout: 60_000,
		});
		expect(r.stderr).toBe("");
		const out = JSON.parse(r.stdout) as {
			results: { action: string; current: boolean }[];
			same: boolean;
		};
		expect(out.results.length).toBeGreaterThan(20);
		expect(out.results.filter((x) => !x.current)).toEqual([]);
		expect(out.same).toBe(true);
	}, 60_000);
});

describe("pi and omp install checks", () => {
	test("read the packages pi and omp recorded, without running either CLI", () => {
		const home = fakeHome();
		const installDir = join(home, ".pulsar-install", "current");
		const piDir = join(home, ".pi", "agent");
		const plugins = join(home, ".omp", "plugins");
		mkdirSync(piDir, { recursive: true });
		mkdirSync(join(plugins, "node_modules"), { recursive: true });
		mkdirSync(join(home, ".omp", "agent"), { recursive: true });
		const pi = (packages: string[]) =>
			writeFileSync(join(piDir, "settings.json"), JSON.stringify({ packages }));
		const lock = (enabled: boolean) =>
			writeFileSync(
				join(plugins, "omp-plugins.lock.json"),
				JSON.stringify({ plugins: { pulsar: { version: "1", enabled } } }),
			);
		const checks = () => {
			const script = `
				const { join } = await import("node:path");
				const root = ${JSON.stringify(root)};
				await (await import(join(root, "src/setup/jsonc.ts"))).loadJsonc();
				const { CLIENTS } = await import(join(root, "src/harnesses/index.ts"));
				const { isCurrent } = await import(join(root, "src/setup/actions.ts"));
				const installDir = ${JSON.stringify(installDir)};
				const ctx = { node: process.execPath, installDir, cli: join(installDir, "dist", "cli.js"), skillSource: "", mcp: false, skillsDir: "/none" };
				const out = {};
				for (const id of ["pi", "omp"])
					for (const a of CLIENTS.find((c) => c.id === id).plan(ctx))
						if (a.describe.includes(" install ")) out[id] = isCurrent(a);
				console.log(JSON.stringify(out));
			`;
			const r = spawnSync(process.execPath, ["-e", script], {
				encoding: "utf8",
				env: cliEnv(home),
				timeout: 60_000,
			});
			expect(r.stderr).toBe("");
			return JSON.parse(r.stdout) as { pi: boolean; omp: boolean };
		};
		expect(checks()).toEqual({ pi: false, omp: false });
		pi(["npm:other", "../../.pulsar-install/current"]);
		symlinkSync(installDir, join(plugins, "node_modules", "pulsar"));
		lock(true);
		expect(checks()).toEqual({ pi: true, omp: true });
		// An older copy still listed, or the plugin turned off: needs `install`.
		pi(["../../.pulsar-install/2.0.0-abc", "../../.pulsar-install/current"]);
		lock(false);
		expect(checks()).toEqual({ pi: false, omp: false });
	}, 60_000);
});

describe("Antigravity wake hooks", () => {
	test("setup and updates merge native wake hooks, and uninstall removes only Pulsar's handlers", async () => {
		const home = fakeHome();
		const config = join(home, ".gemini", "config");
		mkdirSync(config);
		mkdirSync(join(home, ".gemini", "antigravity-cli"));
		const file = join(config, "hooks.json");
		const settingsFile = join(
			home,
			".gemini",
			"antigravity-cli",
			"settings.json",
		);
		const skillFile = join(config, "skills", "pulsar", "SKILL.md");
		const group = "pulsar-native-wake";
		const user = {
			audit: { Stop: [{ type: "command", command: "user-stop", timeout: 4 }] },
			[group]: { SessionStart: [{ type: "command", command: "user-start" }] },
		};
		const mcp = join(config, "mcp_config.json");
		const settings = () => JSON.parse(readFileSync(file, "utf8"));
		writeFileSync(file, JSON.stringify(user, null, 2));
		writeFileSync(
			settingsFile,
			JSON.stringify({ permissions: { allow: ["command(git)"] } }, null, 2),
		);
		const args = ["setup", "--yes", "--client", "antigravity", "--no-mcp"];
		expect(
			run(home, ["setup", "--yes", "--all-detected", "--no-mcp", "--dry-run"])
				.out,
		).toContain("[antigravity] add a PreInvocation hook");
		expect(settings()).toEqual(user);
		const install = {
			PULSAR_INSTALL_ROOT: join(home, "install path with 'quote"),
		};
		const rule = join(config, "rules", "pulsar-wake.md");
		const { PREVIOUS_WAKE_RULES } = await import("../src/setup/antigravity.ts");
		mkdirSync(join(config, "rules"), { recursive: true });
		writeFileSync(rule, PREVIOUS_WAKE_RULES[0]);
		expect(run(home, args, install).code).toBe(0);
		expect(readFileSync(rule, "utf8")).toContain("trigger: always_on");
		expect(readFileSync(rule, "utf8")).toContain("pulsar wake");
		expect(existsSync(skillFile)).toBe(true);
		expect(
			JSON.parse(readFileSync(settingsFile, "utf8")).permissions.allow,
		).toEqual(["command(git)", "command(pulsar wake)"]);
		const configured = settings();
		expect(configured.audit).toEqual(user.audit);
		expect(configured[group].SessionStart).toEqual([
			...user[group].SessionStart,
			{
				type: "command",
				command: expect.stringContaining(" hook antigravity-session"),
				timeout: 40,
			},
		]);
		expect(configured[group].PreInvocation).toEqual([
			configured[group].SessionStart[1],
		]);
		expect(configured[group].PostInvocation).toEqual(
			configured[group].PreInvocation,
		);
		expect(configured[group].Stop).toEqual(configured[group].PreInvocation);
		expect(configured[group].PreToolUse).toEqual([
			{
				matcher: "*",
				hooks: configured[group].PreInvocation,
			},
		]);

		expect(configured[group].SessionStart[1].command).toContain(
			"install path with '\\''quote",
		);
		const hook = spawnSync(
			process.platform === "win32" ? "sh" : "/bin/sh",
			["-c", configured[group].SessionStart[1].command],
			{
				input:
					'{"hookEventName":"PreInvocation","conversationId":"not-a-conversation"}',
				env: cliEnv(home, install),
				encoding: "utf8",
				timeout: 5000,
			},
		);
		expect(hook.status).toBe(0);
		expect(JSON.parse(hook.stdout)).toEqual({});
		expect(existsSync(mcp)).toBe(false);

		const current = readFileSync(file, "utf8");
		expect(run(home, args, install).code).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(current);
		expect(
			run(home, ["setup", "--yes", "--client", "antigravity"], install).code,
		).toBe(0);
		expect(
			JSON.parse(readFileSync(settingsFile, "utf8")).permissions.allow,
		).toEqual(["command(git)", "command(pulsar wake)", "mcp(pulsar/*)"]);
		configured[group].PreInvocation[0].command =
			"/old/node /old/pulsar hook antigravity-session";
		configured[group].PreInvocation.push({ command: "user-prepare" });
		writeFileSync(file, JSON.stringify(configured, null, 2));
		expect(run(home, args, install).code).toBe(0);
		expect(settings()[group].PreInvocation).toEqual([
			configured[group].SessionStart[1],
			{ command: "user-prepare" },
		]);
		expect(run(home, ["setup", "--uninstall", "--yes"], install).code).toBe(0);
		expect(existsSync(rule)).toBe(false);
		expect(existsSync(skillFile)).toBe(false);
		expect(
			JSON.parse(readFileSync(settingsFile, "utf8")).permissions.allow,
		).toEqual(["command(git)"]);
		expect(settings()).toEqual({
			...user,
			[group]: { ...user[group], PreInvocation: [{ command: "user-prepare" }] },
		});
	}, 60_000);

	test("setup leaves malformed hook config intact and reports why", () => {
		const home = fakeHome();
		const config = join(home, ".gemini", "config");
		mkdirSync(config);
		const file = join(config, "hooks.json");
		const invalid = '{ "broken": ';
		writeFileSync(file, invalid);
		const result = run(home, [
			"setup",
			"--yes",
			"--client",
			"antigravity",
			"--no-mcp",
		]);
		expect(result.code).toBe(1);
		expect(result.out).toContain("Invalid JSON");
		expect(readFileSync(file, "utf8")).toBe(invalid);
	}, 60_000);
});

describe("Claude approvals hook", () => {
	const settings = (home: string) => join(home, ".claude", "settings.json");
	const read = (home: string) =>
		JSON.parse(readFileSync(settings(home), "utf8")) as {
			theme?: string;
			hooks?: Record<
				string,
				{ matcher?: string; hooks: { command: string; timeout?: number }[] }[]
			>;
		};
	const ours = (home: string) =>
		(read(home).hooks?.PermissionRequest ?? []).filter((g) =>
			g.hooks.some((h) => h.command.includes(" hook claude-permission")),
		);

	function claudeHome() {
		const home = mkdtempSync(join(tmpdir(), "pulsar-home-"));
		homes.push(home);
		mkdirSync(join(home, ".claude"));
		writeFileSync(
			settings(home),
			JSON.stringify({
				theme: "dark",
				hooks: {
					PermissionRequest: [
						{
							matcher: "Bash",
							hooks: [{ type: "command", command: "my-own-hook" }],
						},
					],
					Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
				},
			}),
		);
		return home;
	}

	test("with the mesh off, setup adds no hook", () => {
		const home = claudeHome();
		const r = run(home, ["setup", "--yes", "--client", "claude", "--no-mcp"]);
		expect(r.code).toBe(0);
		expect(r.out).not.toContain("[claude-approvals]");
		expect(ours(home).length).toBe(0);
		expect(r.out).toContain("Mesh  off · `pulsar mesh on`");
		// A single setting is counted, the MCP server is not.
		expect(r.out).toMatch(/\[claude\] +\d+ hooks · 5 skills · 1 setting/);
	}, 60_000);

	test("an existing install never asks about the approvals hook again, and repairs a drifted one", () => {
		const home = claudeHome();
		const on = {
			PULSAR_DEV_IDENTITY: "dev@example.com",
			PULSAR_HTTP_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
		};
		const args = ["setup", "--client", "claude", "--no-mcp"];
		expect(run(home, [...args, "--yes"], on).code).toBe(0);
		expect(ours(home).length).toBe(1);
		const question = "Relay Claude Code permission prompts to the Pulsar app?";

		const again = run(home, args, on);
		expect(again.code).toBe(0);
		expect(again.out).not.toContain(question);
		expect(again.out).toMatch(/✓ Up to date · \d+ items/);
		// The mesh question was answered by the first run: only the hint now.
		expect(
			run(home, ["setup", "--dry-run", "--client", "claude"]).out,
		).not.toContain("[mesh] ask whether");

		const drifted = read(home);
		const group = drifted.hooks!.PermissionRequest!.find((g) =>
			g.hooks.some((h) => h.command.includes(" hook claude-permission")),
		)!;
		group.hooks[0]!.timeout = 60;
		writeFileSync(settings(home), JSON.stringify(drifted));
		const repair = run(home, args, on);
		expect(repair.code).toBe(0);
		expect(repair.out).toMatch(/\[claude-approvals\] +relay .* repair/);
		expect(repair.out).not.toContain(question);
		expect(repair.out).not.toContain("Apply?");
		expect(repair.out).toContain("updated the PermissionRequest hook");
		// It changed something: it must not claim everything was up to date.
		expect(repair.out).toContain("Done");
		expect(repair.out).not.toContain("Up to date");
		expect(ours(home).length).toBe(1);
		expect(ours(home)[0]!.hooks[0]!.timeout).toBe(86_400);
	}, 60_000);

	test("with the mesh on, setup merges the hook (idempotent); --no-approvals, --uninstall and `mesh off` remove only it", () => {
		const home = claudeHome();
		const args = ["setup", "--yes", "--client", "claude", "--no-mcp"];
		// The mesh on in dev mode: loopback only, no Tailscale or service manager.
		const on = {
			PULSAR_DEV_IDENTITY: "dev@example.com",
			PULSAR_HTTP_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
		};
		const first = run(home, args, on);
		expect(first.code).toBe(0);
		// No passkey enrolled on this machine yet: setup says what that means.
		expect(first.out).toContain(
			"approvals need a passkey on this machine: `pulsar mesh on --prove`",
		);
		expect(run(home, args, on).code).toBe(0);
		const mine = ours(home);
		expect(mine.length).toBe(1);
		expect(mine[0]!.matcher).toBe("*");
		expect(mine[0]!.hooks[0]!.timeout).toBe(86_400);
		expect(mine[0]!.hooks[0]!.command).toContain("--timeout 86400");
		expect(mine[0]!.hooks[0]!.command).toContain(
			join(home, ".pulsar-install", "current", "dist", "cli.js"),
		);
		const s = read(home);
		expect(s.theme).toBe("dark");
		expect(s.hooks?.PermissionRequest?.[0]?.hooks[0]?.command).toBe(
			"my-own-hook",
		);
		expect(s.hooks?.Stop?.map((group) => group.hooks[0]?.command)).toEqual([
			"say done",
			expect.stringContaining(" hook claude-turn"),
		]);

		const doctor = run(home, ["doctor"]);
		// The mesh is off without the env: the hook is there, prompts stay in the terminal.
		expect(doctor.out).toContain(
			"Claude Code approvals: hook installed, but the agent mesh is off",
		);
		// With the app on but no passkey here, doctor says prompts can't be approved yet.
		expect(run(home, ["doctor"], on).out).toContain(
			"Claude Code approvals: approvals need a passkey on this machine",
		);

		const off = run(home, [...args, "--no-approvals"], on);
		expect(off.out).toMatch(/\[claude\] +remove the approvals hook/);
		expect(ours(home).length).toBe(0);
		expect(read(home).hooks?.PermissionRequest?.length).toBe(1);

		expect(run(home, args, on).code).toBe(0);
		expect(ours(home).length).toBe(1);
		expect(run(home, ["setup", "--uninstall", "--yes"]).code).toBe(0);
		expect(ours(home).length).toBe(0);
		expect(read(home).hooks?.PermissionRequest?.[0]?.hooks[0]?.command).toBe(
			"my-own-hook",
		);
		expect(read(home).hooks?.Stop?.length).toBe(1);

		// Leaving the mesh takes the hook too (and its undo record); agent configs stay.
		expect(run(home, args, on).code).toBe(0);
		expect(ours(home).length).toBe(1);
		const left = run(home, ["mesh", "off"]);
		expect(left.code).toBe(0);
		expect(left.out).toContain("removed the approvals hook");
		expect(ours(home).length).toBe(0);
		expect(read(home).hooks?.PermissionRequest?.[0]?.hooks[0]?.command).toBe(
			"my-own-hook",
		);
		expect(
			readFileSync(join(home, ".pulsar-state", "setup.json"), "utf8"),
		).not.toContain("PermissionRequest");
		expect(run(home, ["mesh", "off"]).out).toContain(
			"The agent mesh is already off",
		);

		// Claude Code not selected: no hook.
		expect(
			run(home, ["setup", "--yes", "--client", "cursor", "--no-mcp"], on).code,
		).toBe(0);
		expect(ours(home).length).toBe(0);
	}, 60_000);
});

describe("pulsar mesh, qr and ui with the mesh off", () => {
	test("qr without a terminal and ui fail with the hint; status says off; mesh on refuses in tests", () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-home-"));
		homes.push(home);
		for (const cmd of ["qr", "ui"]) {
			const r = run(home, [cmd]);
			expect(r.code).toBe(1);
			expect(r.out).toContain("the agent mesh is off; run `pulsar mesh on`");
		}
		const status = run(home, ["mesh"]);
		expect(status.code).toBe(0);
		expect(status.out).toContain("mesh off · `pulsar mesh on`");
		// PULSAR_NO_MESH (set by run): never reaches Tailscale or the service manager.
		const on = run(home, ["mesh", "on", "--yes"]);
		expect(on.code).toBe(1);
		expect(on.out).toContain("PULSAR_NO_MESH");
		expect(run(home, ["mesh", "nope"]).out).toContain(
			'unknown mesh command "nope"',
		);
		expect(run(home, ["mesh", "help"]).out).toContain("pulsar mesh off");
		// The old commands are gone.
		for (const cmd of ["remote", "pool"])
			expect(run(home, [cmd]).out).toContain(`unknown command "${cmd}"`);
	}, 60_000);

	test("mesh on needs the copy setup installs", () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-home-"));
		homes.push(home);
		const r = run(home, ["mesh", "on", "--yes"], { PULSAR_NO_MESH: "" });
		expect(r.code).toBe(1);
		expect(r.out).toContain("Run `pulsar setup` first");
	});
});
