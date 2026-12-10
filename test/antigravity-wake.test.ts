import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { DaemonClient } from "../src/client.ts";
import { PROTOCOL_VERSION, type Receipt } from "../src/types.ts";
import {
	agentClient,
	operator,
	registration,
	restoreEnv,
	startDaemon,
	until,
} from "./helpers.ts";

const sessionId = "891ffebd-6d62-42ee-9307-60daffce3c1a";
const other = "a85919cf-aaf9-4b28-9696-622b10585f75";

test.skipIf(process.platform === "win32")(
	"binds the native command tool to its conversation, flushes once and withdraws on disconnect",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const realHome = process.env.HOME;
		process.env.HOME = join(home, "linked-home");
		symlinkSync(home, process.env.HOME);
		const directory = join(home, ".gemini", "antigravity-cli", "presence");
		mkdirSync(directory, { recursive: true });
		const lock = join(directory, `${sessionId}.lock`);
		const cli = join(import.meta.dir, "../src/cli.ts");
		const helper = join(home, "agentapi-fixture.js");
		const calls = join(home, "calls.jsonl");
		writeFileSync(
			helper,
			`#!${process.execPath}
const fs = require("node:fs");
const [command, operation, recipient, text] = process.argv.slice(2);
fs.appendFileSync(process.env.WAKE_FIXTURE_CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
if (command !== "agentapi") process.exit(1);
if (operation === "get-conversation-metadata") {
	const metadata = process.env.EMPTY_METADATA ? null : {conversationId: recipient};
	console.log(JSON.stringify({response: {conversationMetadata: {metadata}}}));
} else {
	if (text.includes("REJECT_FIXTURE")) {console.log(JSON.stringify({error: "rpc error: code = PermissionDenied desc = fixture"})); process.exit(1);}
	if (text.includes("LOST_REPLY")) {console.log(JSON.stringify({error: "rpc error: code = Unavailable desc = fixture"})); process.exit(1);}
	const recipientId = text.includes("WRONG_RESPONSE") ? "different" : recipient;
	console.log(JSON.stringify({response: {sendMessage: {recipientId, content: text}}}));
}
`,
			{ mode: 0o700 },
		);
		const host = spawn(
			process.execPath,
			[
				"-e",
				"require('node:fs').openSync(process.argv.at(-1),'w');process.stdin.resume();process.stdout.write('ready')",
				lock,
			],
			{ argv0: "agy", cwd: home, stdio: ["pipe", "pipe", "ignore"] },
		);
		const ready = once(host.stdout, "data");
		const env = {
			...process.env,
			ANTIGRAVITY_LS_ADDRESS: "fixture",
			ANTIGRAVITY_CONVERSATION_ID: sessionId,
			ANTIGRAVITY_AGENTAPI_EXE: helper,
			WAKE_FIXTURE_CALLS: calls,
		};
		const hook = async (
			event = "SessionStart",
			extraEnv: NodeJS.ProcessEnv = {},
			conversationId = sessionId,
			invocationNum = 0,
			data: Record<string, unknown> = {},
		) => {
			// Stop antigravityParent() from walking past bun test to an outer agy session.
			const proc = spawn(
				process.execPath,
				[
					"-e",
					"const { spawnSync } = require('node:child_process'); const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 1);",
					cli,
					"hook",
					"antigravity-session",
				],
				{
					argv0: "claude",
					env: { ...env, ...extraEnv },
					stdio: ["pipe", "pipe", "pipe"],
					timeout: 10_000,
				},
			);
			let stdout = "",
				stderr = "";
			proc.stdout.on("data", (chunk) => (stdout += chunk));
			proc.stderr.on("data", (chunk) => (stderr += chunk));
			const finished = once(proc, "close");
			proc.stdin.end(
				JSON.stringify({
					hookEventName: event,
					conversationId,
					invocationNum,
					...data,
				}),
			);
			const [code, signal] = await finished;
			if (code !== 0)
				throw new Error(
					`${event} hook for ${conversationId} (invocation ${invocationNum}) exited with ${signal ?? code}. ${stderr.trim()}`.trim(),
				);
			return stdout === "" ? null : JSON.parse(stdout);
		};
		const bus = new DaemonClient();
		const op = await operator();
		let mcp: DaemonClient | undefined;
		try {
			await ready;
			const reg = registration({
				nativeHostToken: crypto.randomUUID(),
				harness: "antigravity",
				role: "mcp",
				pid: host.pid!,
				sessionId,
				cwd: home,
			});
			const native = await agentClient(reg);
			mcp = native.client;
			const id = native.agent.id;
			const send = (body: string, priority = "normal") =>
				op.call<{ message: { id: string }; receipts: Receipt[] }>("send", {
					to: `agent:${id}`,
					body,
					priority,
				});
			const staged = await send("hook test message");
			const urgent = await send("immediate hook message", "urgent");
			const unbound = { ANTIGRAVITY_LS_ADDRESS: "" };
			expect(await hook("PreInvocation", unbound, other)).toEqual({});
			const midTurn = await hook("PreInvocation", unbound, sessionId, 3);
			expect(midTurn.injectSteps).toHaveLength(1);
			expect(daemon.service.registry.get(id)?.status).toBe("busy");
			const detail = () => daemon.service.app.agent({ kind: "terminal" }, id);
			expect((await detail()).state).toBe("busy");
			expect(
				daemon.service.registry.view(daemon.service.registry.get(id)!)
					.capabilities,
			).toMatchObject({ steer: true, wake: false });
			expect(midTurn.injectSteps[0].userMessage).toContain(
				"immediate hook message",
			);
			expect(daemon.service.store.receipt(urgent.message.id, id)).toMatchObject(
				{ state: "delivered", via: "native-hook" },
			);
			expect(daemon.service.store.receipt(staged.message.id, id)?.state).toBe(
				"queued",
			);
			const late = await send("arrived during the final model call", "urgent");
			expect(late.receipts[0]?.via).toBe("pulsar-native-steer");
			expect(await hook("PostInvocation", unbound, sessionId, 0)).toEqual({
				injectSteps: [
					{
						userMessage: expect.stringContaining(
							"arrived during the final model call",
						),
					},
				],
				terminationBehavior: "force_continue",
			});
			expect(daemon.service.store.receipt(late.message.id, id)?.state).toBe(
				"delivered",
			);
			expect(await hook("PostInvocation", unbound, sessionId, 1)).toEqual({});
			expect(daemon.service.store.receipt(staged.message.id, id)?.state).toBe(
				"queued",
			);
			const hookOnly = daemon.service.registry.get(id)!;
			daemon.service.registry.setStatus(hookOnly, "busy");
			const promoted = await send("promoted FYI for hook", "fyi");
			await daemon.service.queue.apply(
				{ kind: "human", login: "test", node: "test" },
				id,
				promoted.message.id,
				"promote",
				{ verified: true },
			);
			expect(
				daemon.service.queue
					.local({ kind: "human", login: "test", node: "test" }, hookOnly)
					.find((item) => item.messageId === promoted.message.id),
			).toMatchObject({ priority: "urgent", state: "steering" });
			expect(
				(await hook("PreInvocation", unbound, sessionId, 4)).injectSteps,
			).toEqual([
				{ userMessage: expect.stringContaining("promoted FYI for hook") },
			]);
			expect(
				daemon.service.store.receipt(promoted.message.id, id),
			).toMatchObject({ state: "delivered", via: "native-hook" });
			const cleanStop = {
				terminationReason: "NO_TOOL_CALL",
				fullyIdle: true,
				continuationActive: false,
				executionNum: 0,
				error: "",
			};
			const boundary = (data = cleanStop) =>
				hook("Stop", unbound, sessionId, 0, data);
			const boundaryFyi = await send("do not start a turn", "fyi");
			expect(await boundary()).toEqual({});
			expect(
				await boundary({ ...cleanStop, terminationReason: "CANCELLED" }),
			).toEqual({});
			expect(await boundary({ ...cleanStop, error: "provider error" })).toEqual(
				{},
			);
			expect(await boundary({ ...cleanStop, fullyIdle: false })).toEqual({});
			expect(await hook("PreInvocation", unbound, sessionId, 4)).toEqual({});
			const next = await send("turn-boundary normal");
			expect(next.receipts[0]?.via).toBe("pulsar-next-turn");

			const outputs = await Promise.all([boundary(), boundary()]);
			expect(outputs.filter((out) => out.decision === "continue")).toEqual([
				{
					decision: "continue",
					reason: "Check for the next queued user message.",
				},
			]);
			expect(daemon.service.store.receipt(next.message.id, id)?.state).toBe(
				"queued",
			);
			expect(await hook("PostInvocation", unbound, sessionId, 4)).toEqual({});
			expect(await hook("PreInvocation", unbound, sessionId, 5)).toEqual({
				injectSteps: [
					{ userMessage: expect.stringContaining("turn-boundary normal") },
				],
			});
			expect(daemon.service.store.receipt(next.message.id, id)?.state).toBe(
				"delivered",
			);
			expect(
				daemon.service.store.receipt(boundaryFyi.message.id, id)?.state,
			).toBe("queued");
			expect(await boundary()).toEqual({});

			daemon.service.registry.setStatus(
				daemon.service.registry.get(id)!,
				"idle",
			);
			const delivery = await Promise.all([
				hook("PreInvocation", unbound),
				hook("PreInvocation", unbound),
			]);
			expect(
				delivery.flatMap((d) => d.injectSteps ?? []).map((d) => d.userMessage),
			).toEqual([expect.stringContaining("hook test message")]);
			await native.client.call("inbox", { markRead: true });
			for (let turn = 0; turn < 2; turn++) {
				expect(await hook("PreInvocation", unbound, sessionId, 0)).toEqual({});
				const later = await send("arrived after an empty first invocation");
				expect(later.receipts[0]?.via).toBe("pulsar-next-turn");
				expect(await boundary()).toMatchObject({ decision: "continue" });
				expect(
					(await hook("PreInvocation", unbound, sessionId, 1)).injectSteps,
				).toHaveLength(1);
				expect(await boundary()).toEqual({});
			}
			const alpha = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			const beta = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
			const db = new DatabaseSync(
				join(directory, "..", "conversation_summaries.db"),
			);
			db.exec(
				"CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, title TEXT, last_modified_time TEXT, status TEXT, killed INTEGER)",
			);
			const insert = db.prepare(
				"INSERT INTO conversation_summaries VALUES (?,?,?,?,'CASCADE_RUN_STATUS_IDLE',0)",
			);
			for (const [key, parent] of [
				[alpha, sessionId],
				[beta, sessionId],
				[other, ""],
			] as const)
				insert.run(key, parent, key, new Date().toISOString());
			// Both children inherit the installed hook. Only the named invocation collects the text.
			await daemon.service.subagents.refresh(id);
			const dest = `${id}/sub:${beta}`;
			const stagedChild = await op.call<{
				message: { id: string };
				receipts: Receipt[];
			}>("send", {
				to: `agent:${dest}`,
				body: "addressed child hook",
				priority: "urgent",
			});
			expect(stagedChild.receipts[0]?.state).toBe("queued");
			expect(
				await hook(
					"PreInvocation",
					{ ...unbound, ANTIGRAVITY_CONVERSATION_ID: alpha },
					alpha,
					1,
				),
			).toEqual({});
			expect(await hook("PreInvocation", unbound, sessionId, 1)).toEqual({});
			const collected = await hook(
				"PreInvocation",
				{ ...unbound, ANTIGRAVITY_CONVERSATION_ID: beta },
				beta,
				1,
			);
			expect(collected.injectSteps).toEqual([
				{ userMessage: expect.stringContaining("addressed child hook") },
			]);
			expect(
				daemon.service.store.receipt(stagedChild.message.id, dest),
			).toMatchObject({ state: "delivered", via: "native-hook" });
			const normalChild = await op.call<{
				message: { id: string };
				receipts: Receipt[];
			}>("send", {
				to: `agent:${dest}`,
				body: "child next-turn boundary",
				priority: "normal",
			});
			expect(normalChild.receipts[0]?.via).toBe("pulsar-next-turn");
			const childHook = (key: string, event: string) =>
				hook(
					event,
					{ ...unbound, ANTIGRAVITY_CONVERSATION_ID: key },
					key,
					2,
					cleanStop,
				);
			expect(await childHook(alpha, "Stop")).toEqual({});
			expect(await boundary()).toEqual({});
			expect(await childHook(beta, "Stop")).toMatchObject({
				decision: "continue",
			});
			expect(await childHook(alpha, "PreInvocation")).toEqual({});
			expect(await childHook(beta, "PreInvocation")).toEqual({
				injectSteps: [
					{ userMessage: expect.stringContaining("child next-turn boundary") },
				],
			});
			expect(
				daemon.service.store.receipt(normalChild.message.id, dest)?.state,
			).toBe("delivered");
			const lost = await send("unconfirmed hook delivery", "urgent");
			const interrupted = new DaemonClient();
			await interrupted.connect(false);
			try {
				await interrupted.call("hello", {
					protocol: PROTOCOL_VERSION,
					registration: { ...reg, role: "cli" },
				});
				await expect(
					interrupted.call("native.hook.collect", {
						pid: reg.pid,
						sessionId: other,
						first: true,
					}),
				).rejects.toThrow("does not match");
				const claimed = await interrupted.call<{
					messages: Array<{ id: string }>;
				}>("native.hook.collect", { pid: reg.pid, sessionId, first: true });
				expect(claimed.messages.map((m) => m.id)).toEqual([lost.message.id]);
			} finally {
				interrupted.close();
			}
			await until(
				() =>
					daemon.service.store.receipt(lost.message.id, id)?.state ===
					"unknown",
			);
			expect(await hook("PreInvocation", unbound)).toEqual({});
			// The preceding invocation ended. A failed or cancelled idle turn
			// updates presence without consuming mail or asking the host to continue.
			daemon.service.registry.idleSettleMs = 0;
			for (const reason of ["CANCELLED", "ERROR"]) {
				await hook("PreInvocation", unbound);
				expect(daemon.service.registry.get(id)?.status).toBe("busy");
				expect(
					await boundary({ ...cleanStop, terminationReason: reason }),
				).toEqual({});
				expect(daemon.service.registry.get(id)?.status).toBe("idle");
				expect((await detail()).state).toBe("idle");
			}
			const queued = await send("queued before bind");
			const fyi = await send("quiet FYI", "fyi");
			expect(queued.receipts[0]?.state).toBe("queued");
			await bus.connect(false);
			await expect(
				bus.call("hello", {
					protocol: PROTOCOL_VERSION,
					registration: { ...reg, role: "wake", sessionId: other },
				}),
			).rejects.toThrow("no longer running");
			await hook("SessionStart", { EMPTY_METADATA: "1" }, sessionId, 3);
			await until(() => {
				try {
					return readFileSync(calls, "utf8").includes(
						"get-conversation-metadata",
					);
				} catch {
					return false;
				}
			}, 8000);
			expect(daemon.service.sessions.wakeFor(id)).toBeFalsy();
			await hook("SessionStart", {}, sessionId, 3);
			await until(
				() =>
					daemon.service.store.receipt(queued.message.id, id)?.state ===
					"delivered",
				8000,
			);
			expect(
				daemon.service.registry.view(daemon.service.registry.get(id)!)
					.capabilities,
			).toMatchObject({ wake: true, steer: true, stop: false });
			// agy denies a PreToolUse `{}`, so with no stop pending the hook prints nothing.
			expect(await hook("PreToolUse", unbound, sessionId, 0)).toBeNull();
			mkdirSync(join(directory, "..", "conversations"), { recursive: true });
			const convDb = new DatabaseSync(
				join(directory, "..", "conversations", `${sessionId}.db`),
			);
			try {
				convDb.exec(
					"CREATE TABLE steps(idx integer primary key, step_type integer, metadata blob);CREATE INDEX idx_steps_step_type ON steps(step_type)",
				);
				convDb
					.prepare("INSERT INTO steps VALUES(0,14,?)")
					.run(Buffer.from([10, 2, 8, 10]));
				const { processStart } = await import("../src/processes.ts");
				const hostBirth = (await processStart(host.pid!, "user"))!;
				const stopReq = await daemon.service.interrupts.hooks.request(
					daemon.service.registry.get(id)!,
					daemon.service.registry.get(id)!,
				);
				expect(stopReq.result).toBe("pending");
				expect(await hook("PreToolUse", unbound, sessionId, 0)).toEqual({
					decision: "deny",
					reason: "Stopped by the Pulsar operator.",
				});
				expect(
					await hook("PreInvocation", unbound, sessionId, 1, {
						initialNumSteps: 1,
					}),
				).toEqual({
					terminationBehavior: "terminate",
				});
				expect(daemon.service.interrupts.hooks.has(id)).toBe(false);
				expect(hostBirth).toBeTruthy();
			} finally {
				convDb.close();
			}
			await hook("SessionStart", {}, sessionId, 3);
			expect(daemon.service.store.receipt(fyi.message.id, id)?.state).toBe(
				"queued",
			);
			const text = "Literal $(whoami)\n--option";
			expect((await send(text)).receipts[0]?.state).toBe("delivered");
			expect((await send("REJECT_FIXTURE")).receipts[0]?.state).toBe("queued");
			const unconfirmed = await send("WRONG_RESPONSE");
			expect(unconfirmed.receipts[0]).toMatchObject({
				state: "unknown",
				via: "native-wake",
			});
			expect(
				daemon.service.store
					.unread(id)
					.some((m) => m.id === unconfirmed.message.id),
			).toBe(false);
			const lostReply = await send("LOST_REPLY");
			expect(lostReply.receipts[0]).toMatchObject({
				state: "unknown",
				via: "native-wake",
			});
			expect(
				daemon.service.store
					.unread(id)
					.some((m) => m.id === lostReply.message.id),
			).toBe(false);
			const sends = readFileSync(calls, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as string[])
				.filter((args) => args[1] === "send-message");
			expect(sends).toHaveLength(5);
			expect(sends.every((args) => args[2] === sessionId)).toBe(true);
			expect(sends[0]![3]).toContain("queued before bind");
			expect(sends[1]![3]).toContain(text);
			const tracked = daemon.service.registry.get(id)!;
			daemon.service.registry.setStatus(tracked, "busy");
			const during = await send("urgent parent while running", "urgent");
			expect(during.receipts[0]).toMatchObject({
				state: "queued",
				via: "pulsar-native-steer",
			});
			expect(
				(await hook("PreInvocation", unbound, sessionId, 4)).injectSteps,
			).toEqual([
				{ userMessage: expect.stringContaining("urgent parent while running") },
			]);
			expect(await hook("PreInvocation", unbound, sessionId, 5)).toEqual({});
			const finalInvocation = await send(
				"urgent missed final invocation",
				"urgent",
			);
			daemon.service.registry.setStatus(tracked, "idle");
			await until(
				() =>
					daemon.service.store.receipt(finalInvocation.message.id, id)
						?.state === "delivered",
			);
			expect(
				daemon.service.store.receipt(finalInvocation.message.id, id)?.via,
			).toBe("native-wake");
			expect(readFileSync(calls, "utf8")).not.toContain(
				"urgent parent while running",
			);
			await hook("PreInvocation", unbound, sessionId, 0);
			const heldAfterError = await send("held after provider failure");
			expect(heldAfterError.receipts[0]?.via).toBe("pulsar-next-turn");
			expect(
				await boundary({
					...cleanStop,
					terminationReason: "ERROR",
					error: "fixture",
				}),
			).toEqual({});
			expect(daemon.service.registry.get(id)?.status).toBe("idle");
			await daemon.service.router.releaseNextTurn(tracked);
			await daemon.service.router.flushQueued(tracked);
			expect(
				daemon.service.store.receipt(heldAfterError.message.id, id),
			).toMatchObject({
				state: "queued",
				via: "pulsar-native-await-prompt",
			});
			expect(readFileSync(calls, "utf8")).not.toContain(
				"held after provider failure",
			);
			expect(
				(await hook("PreInvocation", unbound, sessionId, 0)).injectSteps,
			).toEqual([
				{ userMessage: expect.stringContaining("held after provider failure") },
			]);

			// A newer relay can address only descendants in the native index.
			const childReg = (key: string) => ({
				...reg,
				sessionId: key,
				meta: { nativeRootSessionId: sessionId, nativeToolContext: "1" },
			});
			const stranger = new DaemonClient();
			try {
				await stranger.connect(false);
				await expect(
					stranger.call("hello", {
						protocol: PROTOCOL_VERSION,
						registration: {
							...childReg(alpha),
							nativeHostToken: crypto.randomUUID(),
						},
					}),
				).rejects.toThrow("did not verify");
			} finally {
				stranger.close();
			}
			const own = await agentClient(childReg(alpha));
			try {
				expect(own.agent.id).toBe(`${id}/sub:${alpha}`);
				const dest = `${id}/sub:${beta}`;
				const response = await own.client.call<{
					message: { fromId: string };
					receipts: Receipt[];
				}>("send", {
					to: `agent:${dest}`,
					body: "sibling test",
					priority: "urgent",
				});
				expect(response.message.fromId).toBe(own.agent.id);
				expect(response.receipts).toMatchObject([
					{ agentId: dest, state: "delivered", via: "native-wake" },
				]);
				expect(readFileSync(calls, "utf8")).toContain(
					`"send-message","${beta}"`,
				);
				const status = db.prepare(
					"UPDATE conversation_summaries SET status=? WHERE conversation_id=?",
				);
				status.run("CASCADE_RUN_STATUS_RUNNING", beta);
				await daemon.service.subagents.refresh(id);
				const busyChild = await own.client.call<{
					message: { id: string };
					receipts: Receipt[];
				}>("send", {
					to: `agent:${dest}`,
					body: "urgent busy sibling",
					priority: "urgent",
				});
				expect(busyChild.receipts[0]).toMatchObject({
					state: "queued",
					via: "pulsar-native-steer",
				});
				expect(await hook("PreInvocation", unbound, sessionId, 4)).toEqual({});
				expect(
					(
						await hook(
							"PreInvocation",
							{ ...unbound, ANTIGRAVITY_CONVERSATION_ID: beta },
							beta,
							4,
						)
					).injectSteps,
				).toEqual([
					{ userMessage: expect.stringContaining("urgent busy sibling") },
				]);
				expect(readFileSync(calls, "utf8")).not.toContain(
					"urgent busy sibling",
				);
				const childBoundary = await own.client.call<{
					message: { id: string };
				}>("send", {
					to: `agent:${dest}`,
					body: "sibling already finished turn",
					priority: "urgent",
				});
				status.run("CASCADE_RUN_STATUS_IDLE", beta);
				await daemon.service.subagents.refresh(id);
				await until(
					() =>
						daemon.service.store.receipt(childBoundary.message.id, dest)
							?.state === "delivered",
				);
				expect(
					daemon.service.store.receipt(childBoundary.message.id, dest)?.via,
				).toBe("native-wake");
				for (const [key, error] of [
					[alpha, "already has"],
					[other, "did not verify"],
				] as const) {
					const connection = new DaemonClient();
					try {
						await connection.connect(false);
						await expect(
							connection.call("hello", {
								protocol: PROTOCOL_VERSION,
								registration: childReg(key),
							}),
						).rejects.toThrow(error);
					} finally {
						connection.close();
					}
				}
				await expect(
					own.client.call("hello", {
						protocol: PROTOCOL_VERSION,
						registration: childReg(beta),
					}),
				).rejects.toThrow("different conversation");
				db.prepare(
					"UPDATE conversation_summaries SET killed=1 WHERE conversation_id=?",
				).run(beta);
				await daemon.service.subagents.refresh(id);
				expect(daemon.service.subagents.localTarget(dest)).toBeUndefined();
			} finally {
				own.client.close();
				db.close();
			}
			host.kill();
			daemon.service.sessions.wakeFor(id)?.close?.("test disconnect");
			await until(() => daemon.service.registry.get(id)?.reach === "pull");
			expect((await send("queued after disconnect")).receipts[0]?.state).toBe(
				"queued",
			);
		} finally {
			host.kill();
			mcp?.close();
			bus.close();
			op.close();
			await daemon.stop();
			restoreEnv("HOME", realHome);
			cleanup();
		}
	},
	// This sequence starts over 40 hook processes. Each has its own 10 s deadline.
	120_000,
);

test.skipIf(process.platform === "win32")(
	"the attached hook delivers under scan pressure and skips descriptor checks when empty",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const origHome = process.env.HOME,
			origPath = process.env.PATH;
		const lsof = Bun.which("lsof")!;
		const ps = Bun.which("ps")!;
		const bin = join(home, "bin");
		const directory = join(home, ".gemini", "antigravity-cli", "presence");
		const calls = join(home, "calls");
		mkdirSync(bin);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(bin, "ps"),
			`#!/bin/sh
case "$1" in -axo) echo full-scan >> "${calls}"; exit 1;; esac
exec "${ps}" "$@"
`,
			{ mode: 0o700 },
		);
		writeFileSync(
			join(bin, "lsof"),
			`#!/bin/sh
echo "\${HOOK_FIXTURE_SIDE:-daemon} $*" >> "${calls}"
sleep 3.2
exec "${lsof}" "$@"
`,
			{ mode: 0o700 },
		);
		process.env.HOME = home;
		process.env.PATH = `${bin}${delimiter}${origPath}`;
		process.env.PULSAR_PS = join(bin, "ps");
		const cli = join(import.meta.dir, "../src/cli.ts");
		const lock = join(directory, `${sessionId}.lock`);
		const host = spawn(
			process.execPath,
			[
				"-e",
				`
			const fs = require("node:fs"), { spawnSync } = require("node:child_process");
			const lockFd = fs.openSync(process.argv.at(-1), "w");
			const rl=require("node:readline").createInterface({input:process.stdin});
			console.log("ready");
			rl.on("line", line => {
				if (line === "release") { fs.closeSync(lockFd); console.log("released"); return; }
				const proc = spawnSync(process.execPath,[process.env.HOOK_FIXTURE_CLI,"hook","antigravity-session"],{input:line,encoding:"utf8"});
				console.log(proc.status===0 ? proc.stdout.trim() : JSON.stringify({error: proc.stderr}));
			});
		`,
				lock,
			],
			{
				argv0: "agy",
				cwd: home,
				stdio: ["pipe", "pipe", "inherit"],
				env: {
					...process.env,
					HOOK_FIXTURE_SIDE: "hook",
					HOOK_FIXTURE_CLI: cli,
					ANTIGRAVITY_CONVERSATION_ID: "",
					ANTIGRAVITY_LS_ADDRESS: "",
				},
			},
		);
		const lines = createInterface({ input: host.stdout })[
			Symbol.asyncIterator
		]();
		const invoke = async () => {
			host.stdin.write(
				`${JSON.stringify({
					hookEventName: "PreInvocation",
					invocationNum: 2,
					conversationId: sessionId,
				})}\n`,
			);
			return JSON.parse((await lines.next()).value!);
		};
		const op = await operator();
		let mcp: DaemonClient | undefined;
		try {
			expect((await lines.next()).value).toBe("ready");
			const native = await agentClient(
				registration({
					harness: "antigravity",
					role: "mcp",
					pid: host.pid!,
					sessionId,
					cwd: home,
				}),
			);
			mcp = native.client;
			const id = native.agent.id;
			const staged = await op.call<{ message: { id: string } }>("send", {
				to: `agent:${id}`,
				body: "queued under scan pressure",
				priority: "urgent",
			});
			expect((await invoke()).injectSteps).toEqual([
				{ userMessage: expect.stringContaining("queued under scan pressure") },
			]);
			expect(daemon.service.store.receipt(staged.message.id, id)).toMatchObject(
				{ state: "delivered", via: "native-hook" },
			);
			const checks = readFileSync(calls, "utf8");
			expect(checks).toContain(`hook -n -P -w -Ffn -p ${host.pid}`);
			expect(checks).toContain(`daemon -n -P -w -Ffn -p ${host.pid}`);
			expect(checks).not.toContain("full-scan");
			expect(await invoke()).toEqual({});
			expect(readFileSync(calls, "utf8")).toBe(checks);

			// The saved hook observation cannot authorize delivery after losing its lock.
			host.stdin.write("release\n");
			expect((await lines.next()).value).toBe("released");
			const held = await op.call<{ message: { id: string } }>("send", {
				to: `agent:${id}`,
				body: "hold until verified",
				priority: "urgent",
			});
			expect(await invoke()).toEqual({});
			expect(daemon.service.store.receipt(held.message.id, id)?.state).toBe(
				"queued",
			);
		} finally {
			host.kill();
			op.close();
			mcp?.close();
			await daemon.stop();
			restoreEnv("PATH", origPath);
			delete process.env.PULSAR_PS;
			restoreEnv("HOME", origHome);
			cleanup();
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a child wake registration serves only its exact recipient and can reconnect",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const previousHome = process.env.HOME;
		process.env.HOME = home;
		const directory = join(home, ".gemini", "antigravity-cli");
		mkdirSync(join(directory, "presence"), { recursive: true });
		const host = spawn(
			process.execPath,
			[
				"-e",
				"require('node:fs').openSync(process.argv.at(-1),'w');process.stdin.resume();process.stdout.write('ready')",
				join(directory, "presence", `${sessionId}.lock`),
			],
			{ argv0: "agy", cwd: home, stdio: ["pipe", "pipe", "ignore"] },
		);
		const exit = once(host, "close");
		const clients: DaemonClient[] = [];
		const child = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const sibling = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const root = `antigravity:${sessionId}`;
		const address = `${root}/sub:${child}`;
		const db = new DatabaseSync(join(directory, "conversation_summaries.db"));
		try {
			await once(host.stdout, "data");
			db.exec(
				"CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, title TEXT, last_modified_time TEXT, status TEXT, killed INTEGER)",
			);
			const insert = db.prepare(
				"INSERT INTO conversation_summaries VALUES (?,?,?,?,'CASCADE_RUN_STATUS_IDLE',0)",
			);
			for (const id of [child, sibling])
				insert.run(id, sessionId, id, new Date().toISOString());
			const native = await agentClient(
				registration({
					harness: "antigravity",
					sessionId,
					pid: host.pid,
					cwd: home,
					role: "mcp",
				}),
			);
			clients.push(native.client);
			const op = await operator();
			clients.push(op);
			const { processStart } = await import("../src/processes.ts");
			const birth = (await processStart(host.pid!))!;
			const connect = async (childId: string, stamp = birth) => {
				const client = new DaemonClient();
				clients.push(client);
				await client.connect(false);
				const calls: string[] = [];
				client.on("wake", async (event) => {
					const req = event as { requestId: string; sessionId: string };
					calls.push(req.sessionId);
					await client.call("wake_result", {
						requestId: req.requestId,
						ok: true,
						uncertain: false,
					});
				});
				const reply = await client.call<{
					nativeWake: boolean;
					agent: { id: string };
				}>("hello", {
					protocol: PROTOCOL_VERSION,
					registration: registration({
						harness: "antigravity",
						role: "wake",
						pid: host.pid,
						cwd: home,
						sessionId: childId,
						capabilities: ["wake-children"],
						meta: { nativeRootSessionId: sessionId, nativeWakeBirth: stamp },
					}),
				});
				return { client, calls, reply };
			};
			await expect(connect(child, "incorrect")).rejects.toThrow("verify");
			await expect(connect(other)).rejects.toThrow("verify");
			await expect(connect(sessionId)).rejects.toThrow("verify");
			const relay = await connect(child);
			expect(relay.reply).toMatchObject({
				nativeWake: true,
				agent: { id: address },
			});
			await expect(connect(child)).rejects.toThrow("already has");
			await expect(relay.client.call("inbox")).rejects.toThrow("only serves");
			await expect(
				relay.client.call("send", { to: `agent:${root}`, body: "forged" }),
			).rejects.toThrow("only serves");
			expect(
				await relay.client.call("wake_result", {
					requestId: crypto.randomUUID(),
					ok: true,
				}),
			).toEqual({ ok: false });
			await until(() => !!daemon.service.subagents.localTarget(address));
			const direct = await op.call<{ receipts: Receipt[] }>("send", {
				to: `agent:${address}`,
				body: "named child",
			});
			expect(direct.receipts[0]).toMatchObject({
				state: "delivered",
				via: "native-wake",
				agentId: address,
			});
			await op.call("send", { to: `agent:${root}`, body: "root only" });
			await op
				.call("send", {
					to: `agent:${root}/sub:${sibling}`,
					body: "sibling only",
				})
				.catch(() => {});
			expect(relay.calls).toEqual([child]);
			relay.client.close();
			await until(
				() =>
					!daemon.service.registry.wakeRelay(
						daemon.service.subagents.agentFor(address)!,
					),
			);
			const replacement = await connect(child);
			await until(() => !!daemon.service.subagents.localTarget(address));
			const after = await op.call<{ receipts: Receipt[] }>("send", {
				to: `agent:${address}`,
				body: "after reconnect",
			});
			expect(after.receipts[0]).toMatchObject({
				state: "delivered",
				via: "native-wake",
			});
			expect(replacement.calls).toEqual([child]);
			await expect(
				replacement.client.call("hello", { protocol: PROTOCOL_VERSION }),
			).rejects.toThrow("only serves");
		} finally {
			for (const c of clients) c.close();
			db.close();
			host.kill();
			await exit;
			await daemon.stop();
			restoreEnv("HOME", previousHome);
			cleanup();
		}
	},
	25_000,
);

test.skipIf(process.platform === "win32")(
	"wake-relay Antigravity sessions support steering and pulsar wake no-ops outside Antigravity",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const realHome = process.env.HOME;
		process.env.HOME = home;
		const cli = join(import.meta.dir, "../src/cli.ts");
		const { execFileSync } = await import("node:child_process");
		const directory = join(home, ".gemini", "antigravity-cli", "presence");
		mkdirSync(directory, { recursive: true });
		const lock = join(directory, `${sessionId}.lock`);
		const host = spawn(
			process.execPath,
			[
				"-e",
				"require('node:fs').openSync(process.argv.at(-1),'w');process.stdin.resume();process.stdout.write('ready')",
				lock,
			],
			{ argv0: "agy", cwd: home, stdio: ["pipe", "pipe", "ignore"] },
		);
		const wake = new DaemonClient();
		try {
			await once(host.stdout, "data");
			const out = execFileSync(process.execPath, [cli, "wake"], {
				env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: "" },
				encoding: "utf8",
				timeout: 5000,
			});
			expect(out).toBe("");
			await wake.connect(false);
			const reply = await wake.call<{
				nativeWake: boolean;
				agent: { id: string };
			}>("hello", {
				protocol: PROTOCOL_VERSION,
				registration: registration({
					harness: "antigravity",
					role: "wake",
					pid: host.pid!,
					sessionId,
					cwd: home,
				}),
			});
			expect(reply.nativeWake).toBe(true);
			const agent = daemon.service.registry.get(reply.agent.id)!;
			expect(daemon.service.registry.view(agent).capabilities).toMatchObject({
				wake: true,
				steer: true,
			});
		} finally {
			wake.close();
			host.kill();
			await daemon.stop();
			restoreEnv("HOME", realHome);
			cleanup();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"handles protojson omitted defaults on PreInvocation/Stop, identifies root over child DB, and releases queued messages on idle",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const realHome = process.env.HOME;
		process.env.HOME = home;
		const cli = join(import.meta.dir, "../src/cli.ts");
		const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(convDir, { recursive: true });
		const childId = other;
		const childDb = join(convDir, `${childId}.db`);
		new DatabaseSync(join(convDir, `${sessionId}.db`)).close();
		new DatabaseSync(childDb).close();
		const summaryDb = new DatabaseSync(
			join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
		);
		summaryDb.exec(
			"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT, title TEXT, workspaces_json TEXT, parent_conversation_id TEXT, last_modified_time INTEGER)",
		);
		summaryDb
			.prepare(
				"INSERT INTO conversation_summaries (conversation_id, status, parent_conversation_id, last_modified_time) VALUES (?, ?, ?, ?)",
			)
			.run(childId, "CASCADE_RUN_STATUS_RUNNING", sessionId, Date.now());
		summaryDb.close();

		const helper = join(home, "agentapi-protojson.js");
		const calls = join(home, "calls-protojson.jsonl");
		writeFileSync(
			helper,
			`#!${process.execPath}
const fs = require("node:fs");
const [command, operation, recipient, text] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (command !== "agentapi") process.exit(1);
if (operation === "get-conversation-metadata") {
	console.log(JSON.stringify({response: {conversationMetadata: {metadata: {conversationId: recipient}}}}));
} else {
	console.log(JSON.stringify({response: {sendMessage: {recipientId: recipient, content: text}}}));
}
`,
			{ mode: 0o700 },
		);

		const host = spawn(
			process.execPath,
			[
				"-e",
				"const fs=require('node:fs');fs.openSync(process.argv[1],'r');fs.openSync(process.argv[2],'w');process.stdin.resume();process.stdout.write('ready')",
				childDb,
				(() => {
					const dir = join(home, ".gemini", "antigravity-cli", "presence");
					mkdirSync(dir, { recursive: true });
					return join(dir, `${sessionId}.lock`);
				})(),
			],
			{ argv0: "agy", cwd: home, stdio: ["pipe", "pipe", "ignore"] },
		);
		const wake = new DaemonClient();
		const op = await operator();
		let mcp: DaemonClient | undefined;
		try {
			await once(host.stdout, "data");
			const { antigravityIdent } = await import(
				"../src/harnesses/antigravity-ident.ts"
			);
			const identified = await antigravityIdent.identify!({
				pid: host.pid!,
				sessionId: null,
				cwd: home,
				env: {
					...process.env,
					ANTIGRAVITY_CONVERSATION_ID: sessionId,
					ANTIGRAVITY_LS_ADDRESS: "fixture",
				},
			});
			expect(identified.sessionId).toBe(sessionId);
			expect(identified.meta).toBeUndefined();

			const connected = await agentClient(
				registration({
					nativeHostToken: crypto.randomUUID(),
					harness: "antigravity",
					role: "mcp",
					pid: host.pid!,
					sessionId,
					cwd: home,
				}),
			);
			mcp = connected.client;
			const id = connected.agent.id;

			const runProtoHook = async (
				payload: Record<string, unknown>,
				extraEnv: NodeJS.ProcessEnv = {},
			) => {
				const proc = spawn(
					process.execPath,
					[
						"-e",
						"const { spawnSync } = require('node:child_process'); const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 1);",
						cli,
						"hook",
						"antigravity-session",
					],
					{
						argv0: "claude",
						env: {
							...process.env,
							ANTIGRAVITY_CONVERSATION_ID: sessionId,
							ANTIGRAVITY_LS_ADDRESS: "",
							ANTIGRAVITY_AGENTAPI_EXE: helper,
							...extraEnv,
						},
						stdio: ["pipe", "pipe", "pipe"],
						timeout: 10_000,
					},
				);
				let stdout = "";
				proc.stdout.on("data", (c) => (stdout += c));
				const finished = once(proc, "close");
				proc.stdin.end(
					JSON.stringify({ conversationId: sessionId, ...payload }),
				);
				const [code] = await finished;
				expect(code).toBe(0);
				return stdout ? JSON.parse(stdout) : null;
			};

			// Protojson omits invocationNum: 0 -> should still mark agent busy.
			await runProtoHook({ hookEventName: "PreInvocation" });
			expect(daemon.service.registry.get(id)?.status).toBe("busy");

			// Queue a normal message while busy, then Stop with omitted continuationActive/error/executionNum.
			const queued = await op.call<{
				message: { id: string };
				receipts: Receipt[];
			}>("send", {
				to: `agent:${id}`,
				body: "wake via stop continuation",
			});
			expect(queued.receipts[0]?.via).toBe("pulsar-next-turn");

			const stopOut = await runProtoHook({
				hookEventName: "Stop",
				terminationReason: "NO_TOOL_CALL",
				fullyIdle: true,
			});
			expect(stopOut).toMatchObject({ decision: "continue" });

			// When a wake relay is attached and Stop settles to idle, queued message releases via native-wake.
			await wake.connect(false);
			await wake.call("hello", {
				protocol: PROTOCOL_VERSION,
				registration: registration({
					harness: "antigravity",
					role: "wake",
					pid: host.pid!,
					sessionId,
					cwd: home,
				}),
			});
			const wakeTexts: string[] = [];
			wake.on("wake", async (evt) => {
				const req = evt as { requestId: string; text: string };
				wakeTexts.push(req.text);
				await wake.call("wake_result", { requestId: req.requestId, ok: true });
			});

			await runProtoHook({ hookEventName: "PreInvocation" });
			const queuedRelay = await op.call<{
				message: { id: string };
				receipts: Receipt[];
			}>("send", {
				to: `agent:${id}`,
				body: "wake via relay on stop",
			});
			expect(queuedRelay.receipts[0]?.via).toBe("pulsar-next-turn");
			// Even if agent status was already settled idle before Stop hook arrives:
			daemon.service.registry.applyLiveStatus(
				daemon.service.registry.get(id)!,
				"idle",
				Date.now(),
			);
			const relayStop = await runProtoHook({
				hookEventName: "Stop",
				terminationReason: "NO_TOOL_CALL",
				fullyIdle: true,
			});
			expect(relayStop).toEqual({});
			await until(
				() =>
					daemon.service.store.receipt(queuedRelay.message.id, id)?.state ===
					"delivered",
			);
			expect(wakeTexts.some((t) => t.includes("wake via relay on stop"))).toBe(
				true,
			);
		} finally {
			mcp?.close();
			op.close();
			wake.close();
			host.kill();
			await daemon.stop();
			restoreEnv("HOME", realHome);
			cleanup();
		}
	},
	20_000,
);
