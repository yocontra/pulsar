import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { claudeSessionHook } from "../src/hook.ts";
import type { Approval } from "../src/http/wire.ts";
import { socketPathFor } from "../src/paths.ts";
import type { Principal } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import { startDaemon, withDaemon, withEnv, withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = { kind: "human", login: "me@example.com", node: "p" };
const APPROVALS = { probe: () => null, answerable: () => true };

const permInput = () =>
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
	});

function runCliHook(
	sub: "claude-permission" | "claude-turn",
	home: string,
	stdin: string,
	args: string[] = [],
	extraEnv?: Record<string, string>,
) {
	const child = spawn("node", [cli, "hook", sub, ...args], {
		env: { ...process.env, PULSAR_HOME: home, ...extraEnv },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.on("data", (c) => {
		out += c;
	});
	const done = new Promise<{ code: number | null; out: string }>((r) =>
		child.on("close", (code) => r({ code, out })),
	);
	child.stdin.end(stdin);
	return { child, done };
}

const nextApproval = (
	service: PulsarService,
	pred: (a: Approval) => boolean = (a) => a.state === "pending",
) =>
	new Promise<Approval>((resolve) => {
		const off = service.events.on("approval", ({ approval }) => {
			if (!pred(approval)) return;
			off();
			resolve(approval);
		});
	});

async function enroll(service: PulsarService) {
	const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" });
	await service.approvals.passkeys.verifyRegistration(
		"me@example.com",
		rp,
		auth.register(
			await service.approvals.passkeys.registrationOptions(
				"me@example.com",
				rp,
				{
					label: "iPhone",
				},
			),
		),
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
	const opts = (await service.approvals.options(user, rp, id, decision, {
		note: note ?? null,
	})) as { options: { challenge: string } };
	return service.approvals.decide(user, rp, id, {
		decision,
		...(note ? { note } : {}),
		assertion: auth.assert(opts.options),
	});
}

describe("pulsar hooks", () => {
	test(
		"allow, allow-session, deny & SIGTERM abort",
		() =>
			withDaemon({ approvals: APPROVALS }, async ({ daemon, home }) => {
				const service = daemon.service;
				const auth = await enroll(service);
				for (const [decision, note, want] of [
					["allow-once", undefined, { behavior: "allow" }],
					[
						"allow-session",
						undefined,
						{
							behavior: "allow",
							updatedPermissions: [{ destination: "session" }],
						},
					],
					[
						"deny",
						"not now",
						{
							behavior: "deny",
							message: "Denied from the Pulsar app: not now",
						},
					],
				] as const) {
					const pending = nextApproval(service);
					const run = runCliHook("claude-permission", home, permInput());
					const a = await pending;
					if (decision === "allow-once")
						expect(service.registry.needsYou(a.agentId)?.reason).toBe(
							"approval",
						);
					await decide(service, auth, a.requestId, decision, note);
					const r = await run.done;
					expect(r.code).toBe(0);
					expect(JSON.parse(r.out).hookSpecificOutput.decision).toMatchObject(
						want,
					);
				}

				const pending = nextApproval(service);
				const run = runCliHook("claude-permission", home, permInput());
				const a = await pending;
				const ended = nextApproval(
					service,
					(x) => x.requestId === a.requestId && x.state !== "pending",
				);
				run.child.kill("SIGTERM");
				expect((await run.done).out).toBe("");
				expect((await ended).state).toBe("expired");
				expect(service.registry.needsYou(a.agentId)).toBeNull();
			}),
		30_000,
	);

	test("no-daemon & daemon restart reissue", async () => {
		await withTempDir("pulsar-nodaemon-", async (home) => {
			expect(
				await runCliHook("claude-permission", home, permInput()).done,
			).toEqual({
				code: 0,
				out: "",
			});
		});

		const { daemon, home, cleanup } = await startDaemon({
			approvals: APPROVALS,
		});
		const next = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
			approvals: APPROVALS,
		});
		try {
			const auth = await enroll(daemon.service);
			const p1 = nextApproval(daemon.service);
			const run = runCliHook("claude-permission", home, permInput(), [
				"--timeout",
				"3600",
			]);
			const first = await p1;
			await daemon.stop();
			const p2 = nextApproval(next.service);
			expect(await next.start()).toBe(true);
			const again = await p2;
			expect(next.service.approvals.get(first.requestId)?.outcome).toMatch(
				/^Closed: Pulsar restarted/,
			);
			await decide(next.service, auth, again.requestId, "allow-once");
			expect(
				JSON.parse((await run.done).out).hookSpecificOutput.decision,
			).toEqual({
				behavior: "allow",
			});
		} finally {
			await next.stop();
			cleanup();
		}
	}, 30_000);

	test("a waiting prompt returns to the app when the app starts after the socket", async () => {
		const probe = { probe: () => null };
		const { daemon, home, cleanup } = await startDaemon({
			approvals: APPROVALS,
		});
		let serve = () => {};
		const served = new Promise<void>((r) => {
			serve = r;
		});
		const next = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "serve" } as never,
			startRemote: (async () => {
				await served;
				return {
					transport: { url: "https://localhost" },
					hosts: [],
					close: async () => {},
				};
			}) as never,
			approvals: probe,
		});
		try {
			const auth = await enroll(daemon.service);
			const p1 = nextApproval(daemon.service);
			const run = runCliHook("claude-permission", home, permInput(), [
				"--timeout",
				"3600",
			]);
			await p1;
			await daemon.stop();
			const asked = Promise.withResolvers<void>();
			const retryLater = next.service.approvals.retryLater.bind(
				next.service.approvals,
			);
			next.service.approvals.retryLater = () => {
				const later = retryLater();
				if (later) asked.resolve();
				return later;
			};
			const p2 = nextApproval(next.service);
			expect(await next.start()).toBe(true);
			await Promise.race([asked.promise, run.done]);
			serve();
			const again = await Promise.race([p2, run.done]);
			expect(again).toMatchObject({ state: "pending", tool: "Bash" });
			await decide(
				next.service,
				auth,
				(again as Approval).requestId,
				"allow-once",
			);
			expect(
				JSON.parse((await run.done).out).hookSpecificOutput.decision,
			).toEqual({ behavior: "allow" });
		} finally {
			serve();
			await next.stop();
			cleanup();
		}
	}, 30_000);

	test("live claude-turn stop, silent-socket deadlines & hook repair", async () => {
		await withTempDir("pulsar-turn-e2e-", (claudeDir) =>
			withEnv({ CLAUDE_CONFIG_DIR: claudeDir }, () =>
				withDaemon(async ({ daemon, home }) => {
					const [sessionId, promptId] = [
						crypto.randomUUID(),
						crypto.randomUUID(),
					];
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
					const fire = (hook_event_name: string) =>
						runCliHook(
							"claude-turn",
							home,
							JSON.stringify({
								hook_event_name,
								session_id: sessionId,
								prompt_id: promptId,
							}),
							[],
							{ CLAUDE_CONFIG_DIR: claudeDir },
						).done;
					expect((await fire("UserPromptSubmit")).code).toBe(0);
					expect(daemon.service.registry.canStop(agent)).toBe(true);
					expect(
						await daemon.service.stopAgent({ kind: "terminal" }, id),
					).toMatchObject({ result: "pending", via: "claude-hook" });
					expect(JSON.parse((await fire("PreToolUse")).out)).toMatchObject({
						continue: false,
						hookSpecificOutput: { permissionDecision: "deny" },
					});
					await fire("Stop");
					expect(daemon.service.registry.canStop(agent)).toBe(false);
				}),
			),
		);

		const sid = "00001111-2222-4333-8444-555566667777";
		await withTempDir("pulsar-silent-hook-", async (home) => {
			const sock = socketPathFor(home);
			const sockets = new Set<Socket>();
			const server = createServer((s) => {
				sockets.add(s);
				s.on("close", () => sockets.delete(s));
			});
			await new Promise<void>((r) => server.listen(sock, r));
			try {
				const [turnOut, subOut]: [string[], string[]] = [[], []];
				const t0 = Date.now();
				await claudeSessionHook(
					JSON.stringify({
						hook_event_name: "PreToolUse",
						session_id: sid,
						prompt_id: "turn-1",
					}),
					async (t) => void turnOut.push(t),
					sock,
					process.pid,
					"turn",
					80,
				);
				await claudeSessionHook(
					JSON.stringify({
						hook_event_name: "PreToolUse",
						session_id: sid,
						agent_id: "child-1",
						tool_name: "mcp__pulsar__inbox",
						tool_input: {},
					}),
					async (t) => void subOut.push(t),
					sock,
					process.pid,
					"child",
					80,
				);
				expect([Date.now() - t0 < 1000, turnOut]).toEqual([true, []]);
				expect(JSON.parse(subOut[0]!)).toMatchObject({
					hookSpecificOutput: { permissionDecision: "deny" },
				});
			} finally {
				for (const s of sockets) s.destroy();
				await new Promise<void>((r) => server.close(() => r()));
			}
		});
	}, 40_000);
});
