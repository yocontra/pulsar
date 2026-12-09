import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { claude } from "../src/harnesses/claude.ts";
import type { Approval } from "../src/http/wire.ts";
import { socketPathFor } from "../src/paths.ts";
import type { Principal } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import type { SetupContext } from "../src/setup/actions.ts";
import { loadJsonc } from "../src/setup/jsonc.ts";
import { restoreEnv, startDaemon } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = {
	kind: "human",
	login: "me@example.com",
	node: "phone",
};

const input = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		session_id: "hook-sess",
		prompt_id: "turn-9",
		hook_event_name: "PermissionRequest",
		tool_name: "Bash",
		tool_input: { command: "git init -q", description: "init" },
		permission_suggestions: [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "git init *" }],
				behavior: "allow",
				destination: "localSettings",
			},
		],
		permission_mode: "default",
		cwd: "/tmp/repo",
		transcript_path: "/nonexistent/t.jsonl",
		...over,
	});

/** Runs `pulsar hook claude-permission` from source, as Claude would. */
function runHook(home: string, stdin: string, args: string[] = []) {
	const child = spawn("node", [cli, "hook", "claude-permission", ...args], {
		env: { ...process.env, PULSAR_HOME: home },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let out = "";
	let err = "";
	child.stdout.on("data", (c) => (out += c));
	child.stderr.on("data", (c) => (err += c));
	const started = Date.now();
	const done = new Promise<{
		code: number | null;
		out: string;
		err: string;
		ms: number;
	}>((resolve) =>
		child.on("close", (code) =>
			resolve({ code, out, err, ms: Date.now() - started }),
		),
	);
	child.stdin.end(stdin);
	return { child, done };
}

function nextPending(service: PulsarService): Promise<Approval> {
	return new Promise((resolve) => {
		const off = service.events.on("approval", ({ approval }) => {
			if (approval.state !== "pending") return;
			off();
			resolve(approval);
		});
	});
}

async function enroll(service: PulsarService) {
	const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" });
	const options = await service.approvals.passkeys.registrationOptions(
		"me@example.com",
		rp,
		{ label: "iPhone" },
	);
	await service.approvals.passkeys.verifyRegistration(
		"me@example.com",
		rp,
		auth.register(options),
	);
	return auth;
}

async function decide(
	service: PulsarService,
	auth: SoftAuthenticator,
	id: string,
	decision: "allow-once" | "allow-session" | "deny",
	note?: string,
) {
	const options = await service.approvals.options(user, rp, id, decision, {
		note: note ?? null,
	});
	return service.approvals.decide(user, rp, id, {
		decision,
		...(note ? { note } : {}),
		assertion: auth.assert(
			(options as { options: { challenge: string } }).options,
		),
	});
}

describe("pulsar hook claude-permission (end to end)", () => {
	test("allow, allow for session, deny, terminal answer", async () => {
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => true },
		});
		try {
			const service = daemon.service;
			const auth = await enroll(service);

			// Allow once.
			let pending = nextPending(service);
			let run = runHook(home, input());
			let a = await pending;
			expect(a.tool).toBe("Bash");
			expect(a.agentId).toBe("claude:hook-sess");
			expect(service.registry.needsYou(a.agentId)?.reason).toBe("approval");
			await decide(service, auth, a.requestId, "allow-once");
			let r = await run.done;
			expect(r.code).toBe(0);
			expect(JSON.parse(r.out)).toEqual({
				hookSpecificOutput: {
					hookEventName: "PermissionRequest",
					decision: { behavior: "allow" },
				},
			});

			// Allow for session: the rule comes back scoped to the session.
			pending = nextPending(service);
			run = runHook(home, input());
			a = await pending;
			await decide(service, auth, a.requestId, "allow-session");
			r = await run.done;
			expect(JSON.parse(r.out).hookSpecificOutput.decision).toEqual({
				behavior: "allow",
				updatedPermissions: [
					{
						type: "addRules",
						rules: [{ toolName: "Bash", ruleContent: "git init *" }],
						behavior: "allow",
						destination: "session",
					},
				],
			});

			// Deny with a note.
			pending = nextPending(service);
			run = runHook(home, input());
			a = await pending;
			await decide(service, auth, a.requestId, "deny", "not now");
			r = await run.done;
			expect(JSON.parse(r.out).hookSpecificOutput.decision).toEqual({
				behavior: "deny",
				message: "Denied from the Pulsar app: not now",
			});

			// Claude kills the hook when the terminal prompt is answered (Escape / No).
			pending = nextPending(service);
			run = runHook(home, input());
			a = await pending;
			const ended = new Promise<Approval>((resolve) => {
				const off = service.events.on("approval", ({ approval }) => {
					if (
						approval.requestId !== a.requestId ||
						approval.state === "pending"
					)
						return;
					off();
					resolve(approval);
				});
			});
			run.child.kill("SIGTERM");
			r = await run.done;
			expect(r.out).toBe("");
			const after = await ended;
			expect(after.state).toBe("expired");
			expect(after.outcome).toMatch(/^Connection closed/);
			expect(service.registry.needsYou(a.agentId)).toBeNull();
		} finally {
			await daemon.stop();
			cleanup();
		}
	}, 30_000);

	test("the daemon's timeout prints nothing, so Claude's own prompt decides", async () => {
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, timeoutMs: 300, answerable: () => true },
		});
		try {
			const r = await runHook(home, input()).done;
			expect(r).toMatchObject({ code: 0, out: "" });
		} finally {
			await daemon.stop();
			cleanup();
		}
	}, 20_000);

	test("--timeout from the hook command sets how long the app may answer", async () => {
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => true },
		});
		try {
			for (const [args, ms] of [
				[["--timeout", "86400"], 86_340_000],
				[["--timeout", "3600"], 3_540_000],
				[[], 540_000],
			] as const) {
				const pending = nextPending(daemon.service);
				const h = runHook(home, input(), [...args]);
				const ap = await pending;
				expect(ap.expiresAt - ap.createdAt).toBe(ms);
				h.child.kill("SIGTERM");
				await h.done;
			}
		} finally {
			await daemon.stop();
			cleanup();
		}
	}, 30_000);

	test("a daemon restart: the hook asks the new daemon, and the app's answer still reaches Claude", async () => {
		const approvals = { probe: () => null, answerable: () => true };
		const { daemon, home, cleanup } = await startDaemon({ approvals });
		let next: Daemon | null = null;
		try {
			const auth = await enroll(daemon.service);
			let pending = nextPending(daemon.service);
			const run = runHook(home, input(), ["--timeout", "3600"]);
			const first = await pending;
			// An upgrade: the daemon stops and a new one takes the socket.
			await daemon.stop();
			next = new Daemon({
				socket: socketPathFor(home),
				db: join(home, "pulsar.db"),
				scan: false,
				remote: { mode: "off" },
				approvals,
			});
			pending = nextPending(next.service);
			expect(await next.start()).toBe(true);
			const again = await pending;
			expect(next.service.approvals.get(first.requestId)?.outcome).toMatch(
				/^Closed: Pulsar restarted/,
			);
			expect(again.requestId).not.toBe(first.requestId);
			expect(again.tool).toBe("Bash");
			expect(again.input).toEqual(first.input);
			// Same deadline as the first ask (the time already spent counts).
			expect(Math.abs(again.expiresAt - first.expiresAt)).toBeLessThan(2000);
			await decide(next.service, auth, again.requestId, "allow-once");
			const r = await run.done;
			expect(r.code).toBe(0);
			expect(JSON.parse(r.out).hookSpecificOutput.decision).toEqual({
				behavior: "allow",
			});
		} finally {
			await next?.stop();
			cleanup();
		}
	}, 30_000);

	test("the daemon gone with no new one: the hook waits, then gives up before Claude would", async () => {
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => true },
		});
		try {
			const pending = nextPending(daemon.service);
			// 21 s: the hook gives up 20 s before Claude's timeout, so after ~1 s.
			const run = runHook(home, input(), ["--timeout", "21"]);
			await pending;
			await daemon.stop();
			const r = await run.done;
			expect(r).toMatchObject({ code: 0, out: "" });
			expect(r.ms).toBeLessThan(5000);
		} finally {
			cleanup();
		}
	}, 20_000);

	test("a prompt that starts between daemon processes still accepts the phone's decision", async () => {
		const approvals = { probe: () => null, answerable: () => true };
		const { daemon, home, cleanup } = await startDaemon({ approvals });
		const auth = await enroll(daemon.service);
		await daemon.stop();
		const next = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
			approvals,
		});
		const pending = nextPending(next.service);
		const run = runHook(home, input(), ["--timeout", "3600"]);
		try {
			await new Promise((r) => setTimeout(r, 650));
			expect(await next.start()).toBe(true);
			const card = await pending;
			await decide(next.service, auth, card.requestId, "allow-once");
			expect(
				JSON.parse((await run.done).out).hookSpecificOutput.decision,
			).toEqual({ behavior: "allow" });
		} finally {
			run.child.kill();
			await next.stop();
			cleanup();
		}
	}, 15_000);

	test("no daemon: returns control to Claude after a short startup window", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-nodaemon-"));
		const r = await runHook(home, input()).done;
		expect(r).toMatchObject({ code: 0, out: "", err: "" });
		// 3 retries = 1750 ms backoff plus cold Node startup jitter (~3.1 s on CI).
		expect(r.ms).toBeLessThan(5000);
	});

	test("bad or foreign input: no output", async () => {
		const { daemon, home, cleanup } = await startDaemon();
		try {
			for (const stdin of [
				"not json",
				input({ hook_event_name: "PreToolUse" }),
				input({ tool_input: null }),
				"",
			]) {
				const r = await runHook(home, stdin).done;
				expect(r).toMatchObject({ code: 0, out: "" });
			}
		} finally {
			await daemon.stop();
			cleanup();
		}
	}, 20_000);
});

describe("a prompt from another session id of a Claude process (a teammate, a switch)", () => {
	test("the scan leaves its agent while the prompt is pending; answering clears needs-you", async () => {
		const claudeDir = mkdtempSync(join(tmpdir(), "pulsar-hook-claude-"));
		mkdirSync(join(claudeDir, "sessions"));
		// The hook runs as this process's child: its parent pid is this process.
		writeFileSync(
			join(claudeDir, "sessions", `${process.pid}.json`),
			JSON.stringify({
				pid: process.pid,
				sessionId: "lead-sess",
				cwd: "/tmp/repo",
				name: "lead",
				status: "waiting",
				waitingFor: "permission prompt",
			}),
		);
		const previous = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = claudeDir;
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => true },
		});
		try {
			const service = daemon.service;
			const auth = await enroll(service);
			const scan = () => service.registry.runScan("claude", claude.scan!);
			await scan();
			const pending = nextPending(service);
			const run = runHook(home, input());
			const a = await pending;
			expect(a.agentId).toBe("claude:hook-sess");
			await new Promise((r) => setTimeout(r, 5));
			await scan();
			// Still there, still waiting on the user, still answerable.
			expect(service.registry.get("claude:hook-sess")?.status).not.toBe("gone");
			expect(service.registry.needsYou("claude:hook-sess")?.reason).toBe(
				"approval",
			);
			expect(service.registry.needsYou("claude:lead-sess")).toBeNull();
			await decide(service, auth, a.requestId, "allow-once");
			const r = await run.done;
			expect(JSON.parse(r.out).hookSpecificOutput.decision).toEqual({
				behavior: "allow",
			});
			expect(service.registry.needsYou("claude:hook-sess")).toBeNull();
			// Claude runs the tool: the record leaves `waiting`.
			writeFileSync(
				join(claudeDir, "sessions", `${process.pid}.json`),
				JSON.stringify({
					pid: process.pid,
					sessionId: "lead-sess",
					cwd: "/tmp/repo",
					name: "lead",
					status: "busy",
				}),
			);
			// Once the hook is done, the extra id folds into the process's agent.
			await new Promise((r) => setTimeout(r, 5));
			await scan();
			expect(service.registry.get("claude:hook-sess")).toBeUndefined();
			expect(
				service.registry
					.live()
					.filter((x) => x.pid === process.pid)
					.map((x) => x.id),
			).toEqual(["claude:lead-sess"]);
			expect(service.registry.needsYou("claude:lead-sess")).toBeNull();
		} finally {
			await daemon.stop();
			cleanup();
			restoreEnv("CLAUDE_CONFIG_DIR", previous);
			rmSync(claudeDir, { recursive: true, force: true });
		}
	}, 30_000);

	test("claude-turn and claude-subagent exit within their hook deadline even on a silent socket", async () => {
		const { createServer } = await import("node:net");
		const { claudeSessionHook } = await import("../src/hook.ts");
		const dir = mkdtempSync(join(tmpdir(), "pulsar-hook-timeout-"));
		const sock = join(dir, "silent.sock");
		const sockets = new Set<import("node:net").Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		await new Promise<void>((resolve) => server.listen(sock, resolve));
		try {
			const turnOut: string[] = [];
			const turnStart = Date.now();
			await claudeSessionHook(
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "00001111-2222-4333-8444-555566667777",
					prompt_id: "turn-1",
				}),
				async (text) => {
					turnOut.push(text);
				},
				sock,
				process.pid,
				"turn",
				80,
			);
			expect(Date.now() - turnStart).toBeLessThan(500);
			expect(turnOut).toEqual([]);

			const subOut: string[] = [];
			const subStart = Date.now();
			await claudeSessionHook(
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "00001111-2222-4333-8444-555566667777",
					agent_id: "child-1",
					tool_name: "mcp__pulsar__inbox",
					tool_input: {},
				}),
				async (text) => {
					subOut.push(text);
				},
				sock,
				process.pid,
				"child",
				80,
			);
			expect(Date.now() - subStart).toBeLessThan(500);
			expect(subOut).toHaveLength(1);
			expect(JSON.parse(subOut[0]!)).toMatchObject({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
				},
			});
		} finally {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** Runs `pulsar hook claude-turn|claude-subagent` as a real CLI subprocess. */
function runSessionHook(
	name: "claude-turn" | "claude-subagent",
	home: string,
	stdin: string,
	extraEnv?: Record<string, string>,
) {
	const child = spawn("node", [cli, "hook", name], {
		env: { ...process.env, PULSAR_HOME: home, ...extraEnv },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let out = "";
	let err = "";
	child.stdout.on("data", (c) => (out += c));
	child.stderr.on("data", (c) => (err += c));
	const started = Date.now();
	const done = new Promise<{
		code: number | null;
		out: string;
		err: string;
		ms: number;
	}>((resolve) =>
		child.on("close", (code) =>
			resolve({ code, out, err, ms: Date.now() - started }),
		),
	);
	child.stdin.end(stdin);
	return { child, done };
}

describe("pulsar hook claude-turn and claude-subagent (end to end)", () => {
	test("claude-turn subprocess completes a live daemon round-trip including pending Stop", async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const claudeDir = mkdtempSync(join(tmpdir(), "pulsar-turn-e2e-"));
		const previous = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = claudeDir;
		try {
			const sessionId = crypto.randomUUID();
			const promptId = crypto.randomUUID();
			const id = `claude:${sessionId}`;
			mkdirSync(join(claudeDir, "sessions"), { recursive: true });
			writeFileSync(
				join(claudeDir, "sessions", `${process.pid}.json`),
				JSON.stringify({ pid: process.pid, sessionId }),
			);
			const agent = daemon.service.registry.upsert(
				agentRecord({
					id,
					sessionId,
					pid: process.pid,
					harness: "claude",
					status: "busy",
				}),
			);

			const started = await runSessionHook(
				"claude-turn",
				home,
				JSON.stringify({
					hook_event_name: "UserPromptSubmit",
					session_id: sessionId,
					prompt_id: promptId,
				}),
				{ CLAUDE_CONFIG_DIR: claudeDir },
			).done;
			expect(started).toMatchObject({ code: 0, out: "", err: "" });
			expect(daemon.service.registry.canStop(agent)).toBe(true);

			expect(
				await daemon.service.stopAgent({ kind: "terminal" }, id),
			).toMatchObject({ result: "pending", via: "claude-hook" });

			const blocked = await runSessionHook(
				"claude-turn",
				home,
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: sessionId,
					prompt_id: promptId,
				}),
				{ CLAUDE_CONFIG_DIR: claudeDir },
			).done;
			expect(blocked.code).toBe(0);
			expect(blocked.err).toBe("");
			expect(JSON.parse(blocked.out)).toMatchObject({
				continue: false,
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
				},
			});

			const stopped = await runSessionHook(
				"claude-turn",
				home,
				JSON.stringify({
					hook_event_name: "Stop",
					session_id: sessionId,
					prompt_id: promptId,
				}),
				{ CLAUDE_CONFIG_DIR: claudeDir },
			).done;
			expect(stopped).toMatchObject({ code: 0, out: "", err: "" });
			expect(daemon.service.registry.canStop(agent)).toBe(false);
		} finally {
			restoreEnv("CLAUDE_CONFIG_DIR", previous);
			await daemon.stop();
			cleanup();
			rmSync(claudeDir, { recursive: true, force: true });
		}
	}, 20_000);

	test("claude-turn and claude-subagent subprocesses exit cleanly on a silent socket", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-silent-hook-"));
		const sock = socketPathFor(home);
		const sockets = new Set<Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		await new Promise<void>((resolve) => server.listen(sock, resolve));
		try {
			const turn = await runSessionHook(
				"claude-turn",
				home,
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "00001111-2222-4333-8444-555566667777",
					prompt_id: "turn-1",
				}),
			).done;
			expect(turn).toMatchObject({ code: 0, out: "", err: "" });
			expect(turn.ms).toBeLessThan(3500);

			const sub = await runSessionHook(
				"claude-subagent",
				home,
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "00001111-2222-4333-8444-555566667777",
					agent_id: "child-1",
					tool_name: "mcp__pulsar__inbox",
					tool_input: {},
				}),
			).done;
			expect(sub.code).toBe(0);
			expect(sub.err).toBe("");
			expect(sub.ms).toBeLessThan(3500);
			expect(JSON.parse(sub.out)).toMatchObject({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
				},
			});
		} finally {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(home, { recursive: true, force: true });
		}
	}, 15_000);

	test("claude-turn and claude-subagent subprocesses fail fast when no daemon is running", async () => {
		const home = mkdtempSync(join(tmpdir(), "pulsar-nodaemon-session-"));
		try {
			const turn = await runSessionHook(
				"claude-turn",
				home,
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "00001111-2222-4333-8444-555566667777",
					prompt_id: "turn-1",
				}),
			).done;
			expect(turn).toMatchObject({ code: 0, out: "", err: "" });
			expect(turn.ms).toBeLessThan(2000);

			const sub = await runSessionHook(
				"claude-subagent",
				home,
				JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "00001111-2222-4333-8444-555566667777",
					agent_id: "child-1",
					tool_name: "mcp__pulsar__inbox",
					tool_input: {},
				}),
			).done;
			expect(sub.code).toBe(0);
			expect(sub.err).toBe("");
			expect(sub.ms).toBeLessThan(2000);
			expect(JSON.parse(sub.out)).toMatchObject({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
				},
			});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}, 15_000);

	test("claude.setup.plan detects stale timeout: 2 hooks and repairs them to timeout: 10", async () => {
		await loadJsonc();
		const claudeDir = mkdtempSync(join(tmpdir(), "pulsar-hook-drift-"));
		const installDir = mkdtempSync(join(tmpdir(), "pulsar-install-"));
		const previous = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = claudeDir;
		try {
			writeFileSync(
				join(claudeDir, "settings.json"),
				JSON.stringify(
					{
						hooks: {
							PreToolUse: [
								{
									matcher: "^mcp__pulsar__",
									hooks: [
										{
											type: "command",
											command: `exec ${process.execPath} ${cli} hook claude-subagent`,
											timeout: 2,
											onFailure: "block",
										},
									],
								},
								{
									hooks: [
										{
											type: "command",
											command: `exec ${process.execPath} ${cli} hook claude-turn`,
											timeout: 2,
										},
									],
								},
							],
						},
					},
					null,
					2,
				),
			);

			const setupCtx: SetupContext = {
				node: process.execPath,
				installDir,
				cli,
				skillsRoot: join(installDir, "skills"),
				skills: ["pulsar"],
				mcp: false,
				skillsDir: null,
			};
			const hookActions = claude
				.setup!.plan(setupCtx)
				.filter((action) => action.undo?.type === "hook");
			expect(hookActions).toHaveLength(9);
			for (const action of hookActions) {
				expect(action.check?.()).toBe(false);
				action.apply();
				expect(action.check?.()).toBe(true);
			}

			const saved = JSON.parse(
				readFileSync(join(claudeDir, "settings.json"), "utf8"),
			) as {
				hooks: Record<
					string,
					Array<{ hooks?: Array<{ command?: string; timeout?: number }> }>
				>;
			};
			const installed = Object.values(saved.hooks).flatMap((groups) =>
				groups.flatMap((group) =>
					(group.hooks ?? []).filter(
						(entry) =>
							entry.command?.includes(" hook claude-turn") ||
							entry.command?.includes(" hook claude-subagent"),
					),
				),
			);
			expect(installed).toHaveLength(9);
			for (const entry of installed) {
				expect(entry.timeout).toBe(10);
			}
		} finally {
			restoreEnv("CLAUDE_CONFIG_DIR", previous);
			rmSync(claudeDir, { recursive: true, force: true });
			rmSync(installDir, { recursive: true, force: true });
		}
	});
});
