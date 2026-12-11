import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DaemonClient } from "../src/client.ts";
import { PROTOCOL_VERSION, type Receipt } from "../src/types.ts";
import {
	agyLockPath,
	runAgyHook,
	spawnAgyLockHolder,
	writeFakeAgentapi,
} from "./antigravity-harness.ts";
import {
	agentClient,
	operator,
	registration,
	restoreEnv,
	startDaemon,
	until,
	writeFakeBin,
} from "./helpers.ts";

const sessionId = "891ffebd-6d62-42ee-9307-60daffce3c1a";
const other = "a85919cf-aaf9-4b28-9696-622b10585f75";
const cleanStop = {
	terminationReason: "NO_TOOL_CALL",
	fullyIdle: true,
	continuationActive: false,
	executionNum: 0,
	error: "",
};

function makeConvSummaryDb(dir: string, rows: Array<[string, string]>) {
	const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
	db.exec(
		"CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, title TEXT, last_modified_time TEXT, status TEXT, killed INTEGER); DELETE FROM conversation_summaries;",
	);
	const ins = db.prepare(
		"INSERT INTO conversation_summaries VALUES (?,?,?,?,'CASCADE_RUN_STATUS_IDLE',0)",
	);
	for (const [id, parent] of rows)
		ins.run(id, parent, id, new Date().toISOString());
	return db;
}

test.skipIf(process.platform === "win32")(
	"binds native command tool, delivers via hooks/wake, scopes child hooks & stops via PreToolUse/PreInvocation",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const realHome = process.env.HOME;
		process.env.HOME = join(home, "linked-home");
		symlinkSync(home, process.env.HOME);
		const lock = agyLockPath(home, sessionId);
		const agyRoot = join(home, ".gemini", "antigravity-cli");
		const helper = writeFakeAgentapi(home);
		const calls = join(home, "calls.jsonl");
		const host = await spawnAgyLockHolder(home, lock);
		const env = {
			...process.env,
			ANTIGRAVITY_LS_ADDRESS: "fixture",
			ANTIGRAVITY_CONVERSATION_ID: sessionId,
			ANTIGRAVITY_AGENTAPI_EXE: helper,
			WAKE_FIXTURE_CALLS: calls,
		};
		const unbound = { ANTIGRAVITY_LS_ADDRESS: "" };
		const hook = (
			event = "SessionStart",
			extraEnv: NodeJS.ProcessEnv = unbound,
			conv = sessionId,
			inv = 0,
			data: Record<string, unknown> = {},
		) =>
			runAgyHook({
				env: { ...env, ...extraEnv },
				payload: {
					hookEventName: event,
					conversationId: conv,
					invocationNum: inv,
					...data,
				},
			});
		const op = await operator();
		const bus = new DaemonClient();
		let mcp: DaemonClient | undefined;
		try {
			const reg = registration({
				nativeHostToken: crypto.randomUUID(),
				harness: "antigravity",
				role: "mcp",
				pid: host.pid,
				sessionId,
				cwd: home,
			});
			const native = await agentClient(reg);
			mcp = native.client;
			const id = native.agent.id;
			const rcpt = (mId: string) => daemon.service.store.receipt(mId, id);
			const send = (body: string, priority = "normal", to = `agent:${id}`) =>
				op.call<{
					message: { id: string; fromId: string };
					receipts: Receipt[];
				}>("send", { to, body, priority });

			const staged = await send("hook test message");
			const urgent = await send("immediate hook message", "urgent");
			expect(await hook("PreInvocation", unbound, other)).toEqual({});
			const mid = await hook("PreInvocation", unbound, sessionId, 3);
			expect(mid.injectSteps[0].userMessage).toContain(
				"immediate hook message",
			);
			expect(daemon.service.registry.get(id)?.status).toBe("busy");
			expect(rcpt(urgent.message.id)).toMatchObject({
				state: "delivered",
				via: "native-hook",
			});
			expect(rcpt(staged.message.id)?.state).toBe("queued");

			const late = await send("arrived during final call", "urgent");
			expect(late.receipts[0]?.via).toBe("pulsar-native-steer");
			expect(await hook("PostInvocation", unbound, sessionId, 0)).toEqual({
				injectSteps: [
					{
						userMessage: expect.stringContaining("arrived during final call"),
					},
				],
				terminationBehavior: "force_continue",
			});
			expect(rcpt(late.message.id)?.state).toBe("delivered");

			const promoted = await send("promoted FYI", "fyi");
			await daemon.service.queue.apply(
				{ kind: "human", login: "test", node: "test" },
				id,
				promoted.message.id,
				"promote",
				{ verified: true },
			);
			expect(
				(await hook("PreInvocation", unbound, sessionId, 4)).injectSteps,
			).toEqual([{ userMessage: expect.stringContaining("promoted FYI") }]);

			const boundary = (d = cleanStop) =>
				hook("Stop", unbound, sessionId, 0, d);
			const bFyi = await send("quiet fyi", "fyi");
			expect(await boundary()).toEqual({});
			expect(
				await boundary({ ...cleanStop, terminationReason: "CANCELLED" }),
			).toEqual({});
			const next = await send("turn-boundary normal");
			expect(next.receipts[0]?.via).toBe("pulsar-next-turn");
			const outs = await Promise.all([boundary(), boundary()]);
			expect(outs.filter((o) => o.decision === "continue")).toHaveLength(1);
			expect(
				(await hook("PreInvocation", unbound, sessionId, 5)).injectSteps,
			).toEqual([
				{ userMessage: expect.stringContaining("turn-boundary normal") },
			]);
			expect(rcpt(bFyi.message.id)?.state).toBe("queued");

			daemon.service.registry.setStatus(
				daemon.service.registry.get(id)!,
				"idle",
			);
			const delivery = await Promise.all([
				hook("PreInvocation"),
				hook("PreInvocation"),
			]);
			expect(
				delivery.flatMap((d) => d.injectSteps ?? []).map((d) => d.userMessage),
			).toEqual([expect.stringContaining("hook test message")]);
			await native.client.call("inbox", { markRead: true });

			const alpha = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			const beta = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
			const childReg = (key: string) => ({
				...reg,
				sessionId: key,
				meta: { nativeRootSessionId: sessionId, nativeToolContext: "1" },
			});
			const db = makeConvSummaryDb(agyRoot, [
				[alpha, sessionId],
				[beta, sessionId],
				[other, ""],
			]);
			try {
				await daemon.service.subagents.refresh(id);
				const dest = `${id}/sub:${beta}`;
				const stagedChild = await send(
					"addressed child",
					"urgent",
					`agent:${dest}`,
				);
				expect(
					await hook(
						"PreInvocation",
						{ ...unbound, ANTIGRAVITY_CONVERSATION_ID: alpha },
						alpha,
						1,
					),
				).toEqual({});
				expect(
					(
						await hook(
							"PreInvocation",
							{ ...unbound, ANTIGRAVITY_CONVERSATION_ID: beta },
							beta,
							1,
						)
					).injectSteps,
				).toEqual([
					{ userMessage: expect.stringContaining("addressed child") },
				]);
				expect(
					daemon.service.store.receipt(stagedChild.message.id, dest),
				).toMatchObject({ state: "delivered", via: "native-hook" });

				const stranger = new DaemonClient();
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
				stranger.close();
			} finally {
				db.close();
			}

			const lost = await send("unconfirmed hook delivery", "urgent");
			const cli = new DaemonClient();
			await cli.connect(false);
			await cli.call("hello", {
				protocol: PROTOCOL_VERSION,
				registration: { ...reg, role: "cli" },
			});
			await expect(
				cli.call("native.hook.collect", {
					pid: reg.pid,
					sessionId: other,
					first: true,
				}),
			).rejects.toThrow("does not match");
			const claimed = await cli.call<{ messages: Array<{ id: string }> }>(
				"native.hook.collect",
				{ pid: reg.pid, sessionId, first: true },
			);
			cli.close();
			expect(claimed.messages.map((m) => m.id)).toEqual([lost.message.id]);
			await until(() => rcpt(lost.message.id)?.state === "unknown");

			await hook("Stop", unbound, sessionId, 0, cleanStop);
			const queued = await send("queued before bind");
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
			await until(() => rcpt(queued.message.id)?.state === "delivered", 8000);

			const dbSib = makeConvSummaryDb(agyRoot, [
				[alpha, sessionId],
				[beta, sessionId],
				[other, ""],
			]);
			try {
				await daemon.service.subagents.refresh(id);
				const dest = `${id}/sub:${beta}`;
				const own = await agentClient(childReg(alpha));
				try {
					expect(own.agent.id).toBe(`${id}/sub:${alpha}`);
					const r = await own.client.call<{
						message: { fromId: string };
						receipts: Receipt[];
					}>("send", {
						to: `agent:${dest}`,
						body: "sibling test",
						priority: "urgent",
					});
					expect(r.message.fromId).toBe(own.agent.id);
					expect(r.receipts).toMatchObject([
						{ agentId: dest, state: "delivered", via: "native-wake" },
					]);
					dbSib
						.prepare(
							"UPDATE conversation_summaries SET killed=1 WHERE conversation_id=?",
						)
						.run(beta);
					await daemon.service.subagents.refresh(id);
					expect(daemon.service.subagents.localTarget(dest)).toBeUndefined();
				} finally {
					own.client.close();
				}
			} finally {
				dbSib.close();
			}

			mkdirSync(join(agyRoot, "conversations"), { recursive: true });
			const convDb = new DatabaseSync(
				join(agyRoot, "conversations", `${sessionId}.db`),
			);
			try {
				convDb.exec(
					"CREATE TABLE steps(idx integer primary key, step_type integer, metadata blob)",
				);
				convDb
					.prepare("INSERT INTO steps VALUES(0,14,?)")
					.run(Buffer.from([10, 2, 8, 10]));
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
				).toEqual({ terminationBehavior: "terminate" });
				expect(daemon.service.interrupts.hooks.has(id)).toBe(false);
			} finally {
				convDb.close();
			}

			await hook("SessionStart", {}, sessionId, 3);
			const text = "Literal $(whoami)\n--option";
			expect((await send(text)).receipts[0]?.state).toBe("delivered");
			expect((await send("REJECT_FIXTURE")).receipts[0]?.state).toBe("queued");
			expect((await send("WRONG_RESPONSE")).receipts[0]).toMatchObject({
				state: "unknown",
				via: "native-wake",
			});
			expect((await send("LOST_REPLY")).receipts[0]).toMatchObject({
				state: "unknown",
				via: "native-wake",
			});

			host.close();
			daemon.service.sessions.wakeFor(id)?.close?.("test disconnect");
			await until(() => daemon.service.registry.get(id)?.reach === "pull");
			expect((await send("queued after disconnect")).receipts[0]?.state).toBe(
				"queued",
			);
		} finally {
			host.close();
			mcp?.close();
			bus.close();
			op.close();
			await daemon.stop();
			restoreEnv("HOME", realHome);
			cleanup();
		}
	},
	120_000,
);

test.skipIf(process.platform === "win32")(
	"attached hook delivers under scan pressure and skips descriptor checks when empty",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const origHome = process.env.HOME;
		const origPath = process.env.PATH;
		const lsof = Bun.which("lsof")!;
		const ps = Bun.which("ps")!;
		const bin = join(home, "bin");
		const calls = join(home, "calls");
		mkdirSync(bin);
		writeFakeBin(
			bin,
			"ps",
			`#!/bin/sh\ncase "$1" in -axo) echo full-scan >> "${calls}"; exit 1;; esac\nexec "${ps}" "$@"\n`,
		);
		writeFakeBin(
			bin,
			"lsof",
			`#!/bin/sh\necho "\${HOOK_FIXTURE_SIDE:-daemon} $*" >> "${calls}"\nsleep 3.2\nexec "${lsof}" "$@"\n`,
		);
		process.env.HOME = home;
		process.env.PATH = `${bin}${delimiter}${origPath}`;
		process.env.PULSAR_PS = join(bin, "ps");
		const host = await spawnAgyLockHolder(home, agyLockPath(home, sessionId), {
			interactive: true,
		});
		const invoke = () =>
			host.sendLine({
				hookEventName: "PreInvocation",
				invocationNum: 2,
				conversationId: sessionId,
			});
		const op = await operator();
		let mcp: DaemonClient | undefined;
		try {
			const native = await agentClient(
				registration({
					harness: "antigravity",
					role: "mcp",
					pid: host.pid,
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

			expect(await host.sendLine("release")).toBe("released");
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
			host.close();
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
	"child wake registration serves only its exact recipient, reconnects & wake-relay steers",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const previousHome = process.env.HOME;
		process.env.HOME = home;
		const directory = join(home, ".gemini", "antigravity-cli");
		const host = await spawnAgyLockHolder(home, agyLockPath(home, sessionId));
		const clients: DaemonClient[] = [];
		const child = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const sibling = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const root = `antigravity:${sessionId}`;
		const address = `${root}/sub:${child}`;
		const db = makeConvSummaryDb(directory, [
			[child, sessionId],
			[sibling, sessionId],
		]);
		try {
			const cli = join(import.meta.dir, "../src/cli.ts");
			expect(
				execFileSync(process.execPath, [cli, "wake"], {
					env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: "" },
					encoding: "utf8",
					timeout: 5000,
				}),
			).toBe("");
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
			const birth = (await processStart(host.pid))!;
			const connect = async (childId: string, stamp = birth) => {
				const client = new DaemonClient();
				clients.push(client);
				await client.connect(false);
				const calls: string[] = [];
				client.on("wake", async (ev) => {
					const req = ev as { requestId: string; sessionId: string };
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
			const relay = await connect(child);
			expect(relay.reply).toMatchObject({
				nativeWake: true,
				agent: { id: address },
			});
			await expect(connect(child)).rejects.toThrow("already has");
			await expect(relay.client.call("inbox")).rejects.toThrow("only serves");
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
			relay.client.close();
			await until(
				() =>
					!daemon.service.registry.wakeRelay(
						daemon.service.subagents.agentFor(address)!,
					),
			);
			const replacement = await connect(child);
			await until(() => !!daemon.service.subagents.localTarget(address));
			expect(
				(
					await op.call<{ receipts: Receipt[] }>("send", {
						to: `agent:${address}`,
						body: "after reconnect",
					})
				).receipts[0],
			).toMatchObject({ state: "delivered", via: "native-wake" });
			expect(replacement.calls).toEqual([child]);
		} finally {
			for (const c of clients) c.close();
			db.close();
			host.close();
			await host.exit;
			await daemon.stop();
			restoreEnv("HOME", previousHome);
			cleanup();
		}
	},
	25_000,
);

test.skipIf(process.platform === "win32")(
	"handles protojson omitted defaults on PreInvocation/Stop, identifies root over child DB & releases queued messages",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const realHome = process.env.HOME;
		process.env.HOME = home;
		const convDir = join(home, ".gemini", "antigravity-cli", "conversations");
		mkdirSync(convDir, { recursive: true });
		const childDb = join(convDir, `${other}.db`);
		new DatabaseSync(join(convDir, `${sessionId}.db`)).close();
		new DatabaseSync(childDb).close();
		const summaryDb = makeConvSummaryDb(
			join(home, ".gemini", "antigravity-cli"),
			[[other, sessionId]],
		);
		summaryDb.close();

		const helper = writeFakeAgentapi(home, "agentapi-protojson.js");
		const host = await spawnAgyLockHolder(home, agyLockPath(home, sessionId), {
			openRead: childDb,
		});
		const wake = new DaemonClient();
		const op = await operator();
		let mcp: DaemonClient | undefined;
		try {
			const { antigravityIdent } = await import(
				"../src/harnesses/antigravity-ident.ts"
			);
			const ident = await antigravityIdent.identify!({
				pid: host.pid,
				sessionId: null,
				cwd: home,
				env: {
					...process.env,
					ANTIGRAVITY_CONVERSATION_ID: sessionId,
					ANTIGRAVITY_LS_ADDRESS: "fixture",
				},
			});
			expect(ident).toMatchObject({ sessionId });
			expect(ident?.meta).toBeUndefined();

			const connected = await agentClient(
				registration({
					nativeHostToken: crypto.randomUUID(),
					harness: "antigravity",
					role: "mcp",
					pid: host.pid,
					sessionId,
					cwd: home,
				}),
			);
			mcp = connected.client;
			const id = connected.agent.id;
			const runProtoHook = (payload: Record<string, unknown>) =>
				runAgyHook({
					env: {
						...process.env,
						ANTIGRAVITY_CONVERSATION_ID: sessionId,
						ANTIGRAVITY_LS_ADDRESS: "",
						ANTIGRAVITY_AGENTAPI_EXE: helper,
					},
					payload: { conversationId: sessionId, ...payload },
				});

			await runProtoHook({ hookEventName: "PreInvocation" });
			expect(daemon.service.registry.get(id)?.status).toBe("busy");
			const queued = await op.call<{ receipts: Receipt[] }>("send", {
				to: `agent:${id}`,
				body: "wake via stop continuation",
			});
			expect(queued.receipts[0]?.via).toBe("pulsar-next-turn");
			expect(
				await runProtoHook({
					hookEventName: "Stop",
					terminationReason: "NO_TOOL_CALL",
					fullyIdle: true,
				}),
			).toMatchObject({ decision: "continue" });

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
			const queuedRelay = await op.call<{ message: { id: string } }>("send", {
				to: `agent:${id}`,
				body: "wake via relay on stop",
			});
			daemon.service.registry.applyLiveStatus(
				daemon.service.registry.get(id)!,
				"idle",
				Date.now(),
			);
			expect(
				await runProtoHook({
					hookEventName: "Stop",
					terminationReason: "NO_TOOL_CALL",
					fullyIdle: true,
				}),
			).toEqual({});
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
			host.close();
			await daemon.stop();
			restoreEnv("HOME", realHome);
			cleanup();
		}
	},
	20_000,
);
