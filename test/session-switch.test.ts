import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claude } from "../src/harnesses/claude.ts";
import { Session } from "../src/mcp.ts";
import type { DeliveredMessage, PublicAgent } from "../src/types.ts";
import {
	agentClient,
	operator,
	registration,
	restoreEnv,
	roundTrip,
	startDaemon,
	until,
} from "./helpers.ts";

const claudeDir = mkdtempSync(join(tmpdir(), "pulsar-switch-")),
	previousConfig = process.env.CLAUDE_CONFIG_DIR;
mkdirSync(join(claudeDir, "sessions"));
const record = (
	sessionId: string,
	status = "idle",
	name = "lead-session",
	waitingFor?: string,
) =>
	writeFileSync(
		join(claudeDir, "sessions", `${process.pid}.json`),
		JSON.stringify({
			pid: process.pid,
			sessionId,
			cwd: "/tmp",
			name,
			status,
			...(waitingFor ? { waitingFor } : {}),
		}),
	);

let env: Awaited<ReturnType<typeof startDaemon>>;
const closers: Array<{ close: () => void }> = [],
	reg = () => env.daemon.service.registry,
	scan = () => reg().runScan("claude", claude.scan!),
	forPid = () =>
		reg()
			.live()
			.filter((a) => a.harness === "claude" && a.pid === process.pid);
beforeAll(async () => {
	process.env.CLAUDE_CONFIG_DIR = claudeDir;
	env = await startDaemon();
});
afterEach(async () => {
	for (const c of closers.splice(0)) c.close();
	// A scan can move a still-attached connection onto the next test's session,
	// so wait until the daemon has dropped every closed connection.
	await until(() => env.daemon.service.sessions.size === 0);
});
afterAll(async () => {
	await env.daemon.stop();
	env.cleanup();
	restoreEnv("CLAUDE_CONFIG_DIR", previousConfig);
	rmSync(claudeDir, { recursive: true, force: true });
});

describe("session switching & terminal waits", () => {
	test("stale MCP hello merges on scan and re-routes; Codex threads never merge", async () => {
		record("sess-b1");
		const stale = await agentClient(
			registration({
				harness: "claude",
				sessionId: "sess-a1",
				pid: process.pid,
				cwd: "/tmp",
				role: "mcp",
			}),
		);
		closers.push(stale.client);
		await stale.client.call("set_identity", {
			name: "bench-demo",
			activity: "old",
		});
		const waiting = stale.client.call<{
			event: string;
			message?: DeliveredMessage;
		}>("wait", { for: "message", timeoutSeconds: 10 }, 15_000);
		await roundTrip(stale.client);
		await new Promise((r) => setTimeout(r, 5));
		await scan();
		expect([
			forPid().map((a) => a.id),
			reg().get("claude:sess-a1"),
			reg().get("claude:sess-b1")?.registered,
		]).toEqual([["claude:sess-b1"], undefined, true]);
		expect(
			(await stale.client.call<{ agent: PublicAgent }>("whoami")).agent,
		).toMatchObject({
			id: "claude:sess-b1",
			name: "lead-session",
			activity: null,
		});
		const op = await operator();
		closers.push(op);
		await op.call("send", {
			to: "agent:lead-session",
			body: "hello after resume",
		});
		expect((await waiting).message?.body).toBe("hello after resume");

		for (const sid of ["thread-1", "thread-2"])
			closers.push(
				(
					await agentClient(
						registration({
							harness: "codex",
							sessionId: sid,
							pid: process.pid,
							role: "mcp",
						}),
					)
				).client,
			);
		await scan();
		expect(
			reg()
				.live()
				.filter((x) => x.harness === "codex")
				.map((x) => x.id)
				.sort(),
		).toEqual(["codex:thread-1", "codex:thread-2"]);
	});

	test("an exited session is released when its last connection closes", async () => {
		const pid = spawnSync(process.execPath, ["-e", ""]).pid;
		const r = registration({ harness: "pi", sessionId: "exited-1", pid });
		// The liveness pass is slow on Windows; the dead pid and the closed
		// connection must be proof enough without it.
		const registry = reg();
		const pass = registry.reconcileLiveness;
		registry.reconcileLiveness = () => Promise.resolve();
		try {
			const first = await agentClient(r);
			first.client.close();
			await until(() => env.daemon.service.sessions.size === 0);
			expect(registry.get(first.agent.id)?.status).toBe("gone");
			const next = await agentClient({ ...r, pid: process.pid });
			closers.push(next.client);
			expect(next.agent.id).toBe(first.agent.id);
		} finally {
			registry.reconcileLiveness = pass;
		}
	});

	test("MCP Session follows updated session record", async () => {
		record("sess-a3");
		await scan();
		const s = new Session(
			registration({
				harness: "claude",
				sessionId: "sess-a3",
				pid: process.pid,
				cwd: "/tmp",
				role: "mcp",
				meta: { claudeName: "old-name" },
			}),
			() => {},
		);
		closers.push({ close: () => s.close() });
		await s.call("whoami");
		expect(s.me?.id).toBe("claude:sess-a3");
		record("sess-b3", "idle", "fresh-session");
		await s.call("whoami");
		expect([
			s.me?.id,
			s.registration.meta?.claudeName,
			reg().get("claude:sess-a3"),
		]).toEqual(["claude:sess-b3", "fresh-session", undefined]);
	});

	test("prompt mid-turn stays busy; subagents hold idle; needs-you vs approval", async () => {
		record("sess-c1", "busy");
		await scan();
		const waiter = await agentClient(registration());
		closers.push(waiter.client);
		const name = reg().get("claude:sess-c1")!.name;
		let settled = false;
		const pending = waiter.client
			.call<{ event: string }>(
				"wait",
				{ for: `idle:agent:${name}`, timeoutSeconds: 10 },
				15_000,
			)
			.then((r) => {
				settled = true;
				return r;
			});
		await roundTrip(waiter.client);
		record("sess-c1", "waiting", "lead-session", "permission prompt");
		await scan();
		await roundTrip(waiter.client);
		expect([reg().get("claude:sess-c1")?.status, settled]).toEqual([
			"busy",
			false,
		]);

		const sub = join(claudeDir, "projects", "-tmp", "sess-c1", "subagents"),
			log = join(sub, "agent-a1.jsonl");
		mkdirSync(sub, { recursive: true });
		writeFileSync(log, "{}\n");
		record("sess-c1", "waiting", "lead-session", "dialog open");
		await scan();
		expect(reg().get("claude:sess-c1")?.status).toBe("busy");
		const old = (Date.now() - 2 * 60_000) / 1000;
		utimesSync(log, old, old);
		await scan();
		expect([
			reg().get("claude:sess-c1")?.status,
			(await pending).event,
		]).toEqual(["idle", "idle"]);

		const needs = () => reg().needsYou("claude:sess-d1");
		record("sess-d1", "waiting", "lead-session", "permission prompt");
		await scan();
		expect(needs()).toBeNull();
		await scan();
		expect(needs()).toMatchObject({
			reason: "terminal",
			detail: "Waiting in the terminal: permission prompt",
		});
		reg().setNeedsYou("claude:sess-d1", {
			reason: "approval",
			detail: "Approve Bash: ls",
		});
		await scan();
		expect(needs()?.reason).toBe("approval");
		reg().setNeedsYou("claude:sess-d1", null);
		await scan();
		expect(needs()?.reason).toBe("terminal");
	});

	test("antigravity command card & partial/pid-only scan clearing", async () => {
		const cmd = `printf '${"x".repeat(400)}'\necho done`,
			reportCmd = (step: number | null) =>
				reg().runScan("antigravity", {
					intervalMs: 1000,
					sessions: () => [
						{
							harness: "antigravity",
							sessionId: "terminal-command",
							pid: process.pid,
							cwd: null,
							status: "busy",
							meta: {},
							waitingFor: step === null ? null : { step, commands: [cmd] },
						},
					],
				}),
			card = (id: string) =>
				env.daemon.service.app.views
					.attention()
					.items.find((i) => i.agent.id === id);
		await reportCmd(1);
		expect(card("antigravity:terminal-command")).toBeUndefined();
		await reportCmd(1);
		expect([
			card("antigravity:terminal-command")?.terminal?.commands,
			card("antigravity:terminal-command")?.agent.needsYou?.detail,
		]).toEqual([[cmd], "Command approval"]);
		await reportCmd(2);
		expect(card("antigravity:terminal-command")).toBeUndefined();

		const sid = "33333333-3333-4333-8333-333333333333",
			aid = `antigravity:${sid}`,
			row = (sessionId: string, waitingFor: string | null) => ({
				harness: "antigravity",
				sessionId,
				pid: process.pid,
				cwd: null,
				status: "busy" as const,
				meta: { processStart: "start-1" },
				waitingFor,
			}),
			report = (sessions: ReturnType<typeof row>[], partial = false) =>
				reg().runScan("antigravity", {
					intervalMs: 1000,
					sessions: () => (partial ? { sessions, partial } : sessions),
				});
		await report([row(sid, "Run this command? ls")]);
		await report([row(sid, "Run this command? ls")]);
		expect(card(aid)?.kind).toBe("terminal");
		await report([row(`pid:${process.pid}`, null)]);
		await report([row(`pid:${process.pid}`, null)]);
		expect(card(aid)).toBeUndefined();
		await report([row(sid, "Run this command? ls")]);
		await report([row(sid, "Run this command? ls")]);
		await report([], true);
		expect(card(aid)?.kind).toBe("terminal");
		await report([], true);
		expect([reg().get(aid)?.status !== "gone", card(aid)]).toEqual([
			true,
			undefined,
		]);
	});

	test("a session keeps its tmux pane, and a new process drops it", () => {
		const row = (pid: number, meta: Record<string, string>) =>
			reg().upsert({
				harness: "claude",
				sessionId: "s_pane",
				pid,
				cwd: "/tmp",
				project: null,
				branch: null,
				tags: [],
				registered: false,
				meta,
			}).meta.tmux;
		expect(row(process.pid, { tmux: "%7" })).toBe("%7");
		expect(row(process.pid, {})).toBe("%7");
		expect(row(process.ppid, {})).toBeUndefined();
	});
});
