import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { claudeSessionHook } from "../src/hook.ts";
import { socketPathFor } from "../src/paths.ts";
import { restoreEnv, startDaemon, until } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

test("Claude Stop binds the pending request to its parent session, native process, and prompt", async () => {
	const { daemon, home, cleanup } = await startDaemon();
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = home;
	try {
		const svc = daemon.service;
		const pid = process.pid;
		const sessionId = crypto.randomUUID();
		const id = `claude:${sessionId}`;
		const a = svc.registry.upsert(
			agentRecord({ id, sessionId, pid, harness: "claude", status: "busy" }),
		);
		const dir = join(home, "sessions");
		await mkdir(dir, { recursive: true });
		const sessionFile = join(dir, `${pid}.json`);
		const register = (sessionId: string) =>
			writeFile(sessionFile, JSON.stringify({ pid, sessionId }));
		await register(sessionId);
		const first = crypto.randomUUID(),
			second = crypto.randomUUID();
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
			return response;
		};
		await hook("PreToolUse", first);
		expect(svc.registry.canStop(a)).toBe(false);
		await hook("UserPromptSubmit", first);
		expect(svc.registry.canStop(a)).toBe(true);
		const stop = () => svc.stopAgent({ kind: "terminal" }, id);
		expect(await stop()).toMatchObject({
			result: "pending",
			via: "claude-hook",
		});
		expect(await hook("PreToolUse", first, "child")).toBeUndefined();
		expect(await hook("PostToolUse", second)).toBeUndefined();
		await register(crypto.randomUUID());
		expect(await hook("PreToolUse", first)).toBeUndefined();
		await register(sessionId);
		expect(await hook("PreToolUse", first)).toMatchObject({
			continue: false,
			hookSpecificOutput: { permissionDecision: "deny" },
		});
		// Parallel tools of the stopped turn must also stop.
		expect(await hook("PostToolUse", first)).toMatchObject({ continue: false });
		expect(svc.registry.canStop(a)).toBe(false);
		await hook("UserPromptSubmit", second);
		expect(await hook("PostToolUse", first)).toBeUndefined();
		await hook("Stop", first);
		expect(await hook("PreToolUse", second)).toBeUndefined();
		expect(svc.registry.canStop(a)).toBe(true);
		await hook("StopFailure", second);
		expect(svc.registry.canStop(a)).toBe(false);
	} finally {
		restoreEnv("CLAUDE_CONFIG_DIR", previous);
		await daemon.stop();
		cleanup();
	}
});

test("daemon restart restores only the same process and turn, including a pending Stop", async () => {
	const started = await startDaemon();
	const home = started.home;
	let daemon = started.daemon;
	const pid = process.pid;
	const sessionId = crypto.randomUUID();
	const id = `claude:${sessionId}`;
	const prompt = crypto.randomUUID();
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = home;
	const register = () =>
		daemon.service.registry.upsert(
			agentRecord({ id, sessionId, pid, harness: "claude", status: "busy" }),
		);
	const hook = async (event: string, key: string) => {
		let stopped = false;
		await claudeSessionHook(
			JSON.stringify({
				hook_event_name: event,
				session_id: sessionId,
				prompt_id: key,
			}),
			async (reply) => {
				stopped = JSON.parse(reply).continue === false;
			},
			socketPathFor(home),
			pid,
			"turn",
		);
		return stopped;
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
		return register();
	};
	try {
		await mkdir(join(home, "sessions"), { recursive: true });
		await writeFile(
			join(home, "sessions", `${pid}.json`),
			JSON.stringify({ pid, sessionId }),
		);
		register();
		await hook("UserPromptSubmit", prompt);
		const a = await restart();
		await until(() => daemon.service.registry.canStop(a));
		expect(
			await daemon.service.stopAgent({ kind: "terminal" }, id),
		).toMatchObject({ result: "pending" });
		await restart();
		expect(await hook("PreToolUse", crypto.randomUUID())).toBe(false);
		expect(await hook("PreToolUse", prompt)).toBe(true);
		await restart();
		expect(await hook("PostToolUse", prompt)).toBe(true);
		const next = crypto.randomUUID();
		await hook("UserPromptSubmit", next);
		expect(await hook("PreToolUse", prompt)).toBe(false);
		expect(await hook("PreToolUse", next)).toBe(false);
		await hook("Stop", next);
		expect(daemon.store.metaGet(`claude-turn:${id}`)).toBeNull();
		await hook("UserPromptSubmit", next);
		const storageKey = `claude-turn:${id}`;
		const saved = JSON.parse(daemon.store.metaGet(storageKey)!);
		daemon.store.metaSet(
			storageKey,
			JSON.stringify({ ...saved, state: "pending", birth: "previous process" }),
		);
		const replaced = await restart();
		await until(() => daemon.store.metaGet(storageKey) === null);
		expect(daemon.service.registry.canStop(replaced)).toBe(false);
		expect(await hook("PreToolUse", next)).toBe(false);
	} finally {
		await daemon.stop();
		restoreEnv("CLAUDE_CONFIG_DIR", previous);
		started.cleanup();
	}
});
