import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { claudeSessionHook } from "../src/hook.ts";
import { socketPathFor } from "../src/paths.ts";
import { ClaudeTurnStops } from "../src/service/registry.ts";
import { Store } from "../src/store.ts";
import { restoreEnv, startDaemon, until, withTempDir } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

test("Claude Stop binds to parent session/PID/prompt and survives restart unless process birth changed", async () => {
	const started = await startDaemon();
	const home = started.home;
	let daemon = started.daemon;
	const pid = process.pid;
	const sessionId = crypto.randomUUID();
	const id = `claude:${sessionId}`;
	const prev = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = home;
	const registerAgent = () =>
		daemon.service.registry.upsert(
			agentRecord({ id, sessionId, pid, harness: "claude", status: "busy" }),
		);
	const sessionFile = join(home, "sessions", `${pid}.json`);
	// Each write gets a new mtime. The session cache keys on mtime, size and
	// inode, and Windows can keep the same mtime for two fast writes of the
	// same size, so the hook would read the old session.
	let stamp = Date.now() / 1000;
	const writePidSession = async (sid: string) => {
		await writeFile(sessionFile, JSON.stringify({ pid, sessionId: sid }));
		stamp += 1;
		await utimes(sessionFile, stamp, stamp);
	};
	const hook = async (event: string, prompt: string, child?: string) => {
		let response: unknown;
		await claudeSessionHook(
			JSON.stringify({
				hook_event_name: event,
				prompt_id: prompt,
				session_id: sessionId,
				agent_id: child,
			}),
			async (text) => {
				response = JSON.parse(text);
			},
			socketPathFor(home),
			pid,
			"turn",
		);
		return response as
			| { continue?: boolean; hookSpecificOutput?: unknown }
			| undefined;
	};
	const restart = async () => {
		await daemon.stop();
		daemon = new Daemon({
			socket: socketPathFor(home),
			db: join(home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
		});
		expect(await daemon.start()).toBe(true);
		return registerAgent();
	};
	try {
		await mkdir(join(home, "sessions"), { recursive: true });
		await writePidSession(sessionId);
		const a = registerAgent();
		const first = crypto.randomUUID();
		const second = crypto.randomUUID();

		await hook("PreToolUse", first);
		expect(daemon.service.registry.canStop(a)).toBe(false);
		await hook("UserPromptSubmit", first);
		expect(daemon.service.registry.canStop(a)).toBe(true);
		expect(
			await daemon.service.stopAgent({ kind: "terminal" }, id),
		).toMatchObject({ result: "pending", via: "claude-hook" });
		expect(await hook("PreToolUse", first, "child")).toBeUndefined();
		expect(await hook("PostToolUse", second)).toBeUndefined();
		await writePidSession(crypto.randomUUID());
		expect(await hook("PreToolUse", first)).toBeUndefined();
		await writePidSession(sessionId);
		expect(await hook("PreToolUse", first)).toMatchObject({
			continue: false,
			hookSpecificOutput: { permissionDecision: "deny" },
		});
		expect(await hook("PostToolUse", first)).toMatchObject({ continue: false });
		expect(daemon.service.registry.canStop(a)).toBe(false);
		await hook("UserPromptSubmit", second);
		expect(await hook("PostToolUse", first)).toBeUndefined();
		await hook("Stop", first);
		expect(await hook("PreToolUse", second)).toBeUndefined();
		expect(daemon.service.registry.canStop(a)).toBe(true);
		await hook("StopFailure", second);
		expect(daemon.service.registry.canStop(a)).toBe(false);

		const prompt = crypto.randomUUID();
		await hook("UserPromptSubmit", prompt);
		const restored = await restart();
		await until(() => daemon.service.registry.canStop(restored));
		expect(
			await daemon.service.stopAgent({ kind: "terminal" }, id),
		).toMatchObject({ result: "pending" });
		await restart();
		expect(await hook("PreToolUse", crypto.randomUUID())).toBeUndefined();
		expect((await hook("PreToolUse", prompt))?.continue).toBe(false);
		await restart();
		expect((await hook("PostToolUse", prompt))?.continue).toBe(false);
		const next = crypto.randomUUID();
		await hook("UserPromptSubmit", next);
		expect(await hook("PreToolUse", prompt)).toBeUndefined();
		expect(await hook("PreToolUse", next)).toBeUndefined();
		await hook("Stop", next);
		const storageKey = `claude-turn:${id}`;
		expect(daemon.store.metaGet(storageKey)).toBeNull();
		await hook("UserPromptSubmit", next);
		const saved = JSON.parse(daemon.store.metaGet(storageKey)!);
		daemon.store.metaSet(
			storageKey,
			JSON.stringify({ ...saved, state: "pending", birth: "previous process" }),
		);
		const replaced = await restart();
		await until(() => daemon.store.metaGet(storageKey) === null);
		expect(daemon.service.registry.canStop(replaced)).toBe(false);
		expect(await hook("PreToolUse", next)).toBeUndefined();
	} finally {
		await daemon.stop();
		restoreEnv("CLAUDE_CONFIG_DIR", prev);
		started.cleanup();
	}
});

// Windows reads the start time with PowerShell, so a `ps` on PATH counts nothing.
test.skipIf(process.platform === "win32")(
	"a tool boundary runs ps only when it can change the turn",
	() =>
		withTempDir("turn-stops-", async (home) => {
			const calls = join(home, "calls");
			const ps = join(home, "ps");
			const prev = {
				PATH: process.env.PATH,
				CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
			};
			const store = new Store(":memory:");
			// The start time of this process is cached, so use another one.
			const child = spawn(process.execPath, [
				"-e",
				"setInterval(() => {}, 1e6)",
			]);
			const pid = child.pid!;
			try {
				await writeFile(calls, "");
				await writeFile(
					ps,
					`#!/bin/sh\necho x >> '${calls}'\nPATH=/usr/bin:/bin exec ps "$@"\n`,
				);
				await chmod(ps, 0o755);
				process.env.PATH = `${home}${delimiter}${prev.PATH}`;
				process.env.CLAUDE_CONFIG_DIR = home;
				const sessionId = crypto.randomUUID();
				await mkdir(join(home, "sessions"));
				await writeFile(
					join(home, "sessions", `${pid}.json`),
					JSON.stringify({ pid, sessionId }),
				);
				const agent = agentRecord({ sessionId, pid, status: "busy" });
				const stops = new ClaudeTurnStops(store, () => false);
				const prompt = crypto.randomUUID();
				const observe = async (event: string, permissionMode?: string) => {
					const before = (await readFile(calls, "utf8")).length;
					const stop = await stops.observe(agent, {
						sessionId,
						pid,
						prompt,
						event,
						permissionMode,
					});
					const ran = (await readFile(calls, "utf8")).length > before;
					return { stop, ran };
				};
				const quiet = { stop: false, ran: false };
				const checked = { stop: false, ran: true };

				expect(await observe("UserPromptSubmit", "default")).toEqual(checked);
				for (let i = 0; i < 10; i++) {
					expect(await observe("PreToolUse", "default")).toEqual(quiet);
					expect(await observe("PostToolUse")).toEqual(quiet);
				}
				expect(await observe("PreToolUse", "plan")).toEqual(checked);
				expect(agent.meta.claudeTurnMode).toBe("plan");
				expect(await observe("PostToolUse", "plan")).toEqual(quiet);

				expect(await stops.request(agent)).toMatchObject({ result: "pending" });
				const stopped = { stop: true, ran: true };
				expect(await observe("PreToolUse", "plan")).toEqual(stopped);
				expect(await observe("PostToolUse", "plan")).toEqual(stopped);
				expect(await observe("Stop")).toEqual(checked);
				expect(agent.meta.claudeTurnMode).toBeUndefined();
			} finally {
				child.kill();
				restoreEnv("PATH", prev.PATH);
				restoreEnv("CLAUDE_CONFIG_DIR", prev.CLAUDE_CONFIG_DIR);
				store.close();
			}
		}),
);
