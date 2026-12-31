import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DaemonClient } from "../src/client.ts";
import { driverFor } from "../src/harnesses/index.ts";
import { PROTOCOL_VERSION, type Receipt } from "../src/types.ts";
import {
	agyLockPath,
	cleanAgyEnv,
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

const savedAgyEnv: Array<[string, string | undefined]> = [];
beforeAll(() => {
	for (const k of Object.keys(process.env)) {
		if (!k.startsWith("ANTIGRAVITY_")) continue;
		savedAgyEnv.push([k, process.env[k]]);
		delete process.env[k];
	}
});
afterAll(() => {
	for (const [k, v] of savedAgyEnv) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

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
	"binds native command tool, delivers via hooks/wake, scopes child hooks & stops",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const realHome = process.env.HOME;
		process.env.HOME = join(home, "linked-home");
		symlinkSync(home, process.env.HOME);
		const lock = agyLockPath(home, sessionId);
		const agyRoot = join(home, ".gemini/antigravity-cli");
		const helper = writeFakeAgentapi(home);
		const calls = join(home, "calls.jsonl");
		const host = await spawnAgyLockHolder(home, lock);
		const env = cleanAgyEnv({
			ANTIGRAVITY_LS_ADDRESS: "fixture",
			ANTIGRAVITY_CONVERSATION_ID: sessionId,
			ANTIGRAVITY_AGENTAPI_EXE: helper,
			WAKE_FIXTURE_CALLS: calls,
		});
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
			expect(
				(await hook("PreInvocation", unbound, sessionId, 3)).injectSteps[0]
					.userMessage,
			).toContain("immediate hook message");
			expect([
				daemon.service.registry.get(id)?.status,
				rcpt(urgent.message.id)?.via,
				rcpt(staged.message.id)?.state,
			]).toEqual(["busy", "native-hook", "queued"]);

			const late = await send("arrived during final call", "urgent");
			expect(late.receipts[0]?.via).toBe("pulsar-native-steer");
			expect(await hook("PostInvocation", unbound, sessionId, 0)).toEqual({
				injectSteps: [
					{ userMessage: expect.stringContaining("arrived during final call") },
				],
				terminationBehavior: "force_continue",
			});

			const boundary = (d = cleanStop) =>
				hook("Stop", unbound, sessionId, 0, d);
			const bFyi = await send("quiet fyi", "fyi");
			expect(
				await boundary({ ...cleanStop, terminationReason: "CANCELLED" }),
			).toEqual({});
			const next = await send("turn-boundary normal");
			expect(next.receipts[0]?.via).toBe("pulsar-next-turn");
			expect(
				(await Promise.all([boundary(), boundary()])).filter(
					(o) => o.decision === "continue",
				),
			).toHaveLength(1);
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
				).toMatchObject({
					state: "delivered",
					via: "native-hook",
				});

				const connectAs = async (
					over: Partial<ReturnType<typeof registration>>,
				) => {
					const c = new DaemonClient();
					await c.connect(false);
					const hello = c.call("hello", {
						protocol: PROTOCOL_VERSION,
						registration: { ...reg, ...over },
					});
					return { c, hello };
				};

				const stranger = await connectAs({
					...childReg(alpha),
					nativeHostToken: crypto.randomUUID(),
				});
				await expect(stranger.hello).rejects.toThrow("did not verify");
				stranger.c.close();

				const driver = driverFor("antigravity")!;
				const verify = driver.verifyWakeHost!;
				let proofs = 0;
				driver.verifyWakeHost = (...args) => {
					proofs++;
					return verify(...args);
				};
				try {
					for (const expected of [1, 2]) {
						const child = await connectAs({ ...childReg(alpha), role: "cli" });
						await child.hello;
						await child.c.call("native.hook.collect", {
							pid: reg.pid,
							sessionId: alpha,
							phase: "post",
						});
						child.c.close();
						// One proof for each connection, and never one for two.
						expect(proofs).toBe(expected);
					}
				} finally {
					driver.verifyWakeHost = verify;
				}

				const lost = await send("unconfirmed hook delivery", "urgent");
				const cli = await connectAs({ role: "cli" });
				await cli.hello;
				await expect(
					cli.c.call("native.hook.collect", {
						pid: reg.pid,
						sessionId: other,
						first: true,
					}),
				).rejects.toThrow("does not match");
				const claimed = await cli.c.call<{ messages: Array<{ id: string }> }>(
					"native.hook.collect",
					{ pid: reg.pid, sessionId, first: true },
				);
				cli.c.close();
				expect(claimed.messages.map((m) => m.id)).toEqual([lost.message.id]);
				await until(() => rcpt(lost.message.id)?.state === "unknown");

				await hook("Stop", unbound, sessionId, 0, cleanStop);
				const queued = await send("queued before bind");
				const wrongWake = await connectAs({ role: "wake", sessionId: other });
				await expect(wrongWake.hello).rejects.toThrow("no longer running");
				wrongWake.c.close();
				await hook("SessionStart", {}, sessionId, 3);
				await until(() => rcpt(queued.message.id)?.state === "delivered", 8000);

				const own = await agentClient(childReg(alpha));
				try {
					const r = await own.client.call<{
						message: { fromId: string };
						receipts: Receipt[];
					}>("send", {
						to: `agent:${dest}`,
						body: "sibling",
						priority: "urgent",
					});
					expect([r.message.fromId, r.receipts[0]?.via]).toEqual([
						own.agent.id,
						"native-wake",
					]);
				} finally {
					own.client.close();
				}
			} finally {
				db.close();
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
				expect(
					(
						await daemon.service.interrupts.hooks.request(
							daemon.service.registry.get(id)!,
							daemon.service.registry.get(id)!,
						)
					).result,
				).toBe("pending");
				expect(await hook("PreToolUse", unbound, sessionId, 0)).toEqual({
					decision: "deny",
					reason: "Stopped by the Pulsar operator.",
				});
				expect(
					await hook("PreInvocation", unbound, sessionId, 1, {
						initialNumSteps: 1,
					}),
				).toEqual({ terminationBehavior: "terminate" });
			} finally {
				convDb.close();
			}

			await hook("SessionStart", {}, sessionId, 3);
			expect(
				(await send("Literal $(whoami)\n--option")).receipts[0]?.state,
			).toBe("delivered");
			expect((await send("WRONG_RESPONSE")).receipts[0]).toMatchObject({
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
				{
					state: "delivered",
					via: "native-hook",
				},
			);
			const checks = readFileSync(calls, "utf8");
			expect(checks).toContain(`hook -n -P -w -Ffn -p ${host.pid}`);
			expect(checks).not.toContain("full-scan");
			expect(await invoke()).toEqual({});
			expect(readFileSync(calls, "utf8")).toBe(checks);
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
	"child wake registration serves only exact recipient & handles protojson omitted defaults",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		const previousHome = process.env.HOME;
		process.env.HOME = home;
		const directory = join(home, ".gemini/antigravity-cli");
		const host = await spawnAgyLockHolder(home, agyLockPath(home, sessionId));
		const clients: DaemonClient[] = [];
		const child = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const address = `antigravity:${sessionId}/sub:${child}`;
		const db = makeConvSummaryDb(directory, [[child, sessionId]]);
		try {
			const native = await agentClient(
				registration({
					harness: "antigravity",
					sessionId,
					pid: host.pid,
					cwd: home,
					role: "mcp",
				}),
			);
			const op = await operator();
			clients.push(native.client, op);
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
			for (const [cid, stamp] of [
				[child, "incorrect"],
				[other, birth],
			] as const)
				await expect(connect(cid, stamp)).rejects.toThrow("verify");
			const relay = await connect(child);
			expect(relay.reply).toMatchObject({
				nativeWake: true,
				agent: { id: address },
			});
			await expect(connect(child)).rejects.toThrow("already has");
			await expect(relay.client.call("inbox")).rejects.toThrow("only serves");
			await until(() => !!daemon.service.subagents.localTarget(address));
			expect(
				(
					await op.call<{ receipts: Receipt[] }>("send", {
						to: `agent:${address}`,
						body: "named child",
					})
				).receipts[0],
			).toMatchObject({
				state: "delivered",
				via: "native-wake",
				agentId: address,
			});
			expect(relay.calls).toEqual([child]);

			const session2 = "991ffebd-6d62-42ee-9307-60daffce3c1b";
			const helper = writeFakeAgentapi(home, "agentapi-protojson.js");
			const host2 = await spawnAgyLockHolder(home, agyLockPath(home, session2));
			const mcp2 = await agentClient(
				registration({
					harness: "antigravity",
					role: "mcp",
					pid: host2.pid,
					sessionId: session2,
					cwd: home,
				}),
			);
			clients.push(mcp2.client);
			try {
				const runProto = (payload: Record<string, unknown>) =>
					runAgyHook({
						env: cleanAgyEnv({
							ANTIGRAVITY_CONVERSATION_ID: session2,
							ANTIGRAVITY_LS_ADDRESS: "",
							ANTIGRAVITY_AGENTAPI_EXE: helper,
						}),
						payload: { conversationId: session2, ...payload },
					});
				await runProto({ hookEventName: "PreInvocation" });
				const id2 = mcp2.agent.id;
				expect(
					(
						await op.call<{ receipts: Receipt[] }>("send", {
							to: `agent:${id2}`,
							body: "wake via stop continuation",
						})
					).receipts[0]?.via,
				).toBe("pulsar-next-turn");
				expect(
					await runProto({
						hookEventName: "Stop",
						terminationReason: "NO_TOOL_CALL",
						fullyIdle: true,
					}),
				).toMatchObject({ decision: "continue" });
			} finally {
				host2.close();
			}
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
	45_000,
);

test.skipIf(process.platform === "win32")(
	"Stop hook bypasses idleSettleMs for active wake relay & hook hints once when wake is inactive",
	async () => {
		const { daemon, home, cleanup } = await startDaemon();
		daemon.service.registry.idleSettleMs = 4000;
		const origHome = process.env.HOME;
		process.env.HOME = home;
		const helper = writeFakeAgentapi(home);
		const calls = join(home, "calls.jsonl");
		const host = await spawnAgyLockHolder(home, agyLockPath(home, sessionId));
		const env = cleanAgyEnv({
			ANTIGRAVITY_LS_ADDRESS: "fixture",
			ANTIGRAVITY_CONVERSATION_ID: sessionId,
			ANTIGRAVITY_AGENTAPI_EXE: helper,
			WAKE_FIXTURE_CALLS: calls,
		});
		const unbound = { ANTIGRAVITY_LS_ADDRESS: "" };
		const hook = (
			event: string,
			extraEnv: NodeJS.ProcessEnv = unbound,
			inv = 0,
			data: Record<string, unknown> = {},
		) =>
			runAgyHook({
				env: { ...env, ...extraEnv },
				payload: {
					hookEventName: event,
					conversationId: sessionId,
					invocationNum: inv,
					...data,
				},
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
			const send = (body: string, priority = "normal") =>
				op.call<{ message: { id: string }; receipts: Receipt[] }>("send", {
					to: `agent:${id}`,
					body,
					priority,
				});

			await send("first without wake", "urgent");
			const first = await hook("PreInvocation", unbound, 1);
			expect(first.injectSteps[0].userMessage).toContain(
				"Antigravity wake is not active for this process",
			);

			await send("second without wake", "urgent");
			const second = await hook("PreInvocation", unbound, 2);
			expect(second.injectSteps[0].userMessage).not.toContain(
				"Antigravity wake is not active for this process",
			);

			await hook("SessionStart", {}, 3);
			await until(() => daemon.service.registry.get(id)?.reach === "push");

			await hook("PreInvocation", unbound, 4);
			expect(daemon.service.registry.get(id)?.status).toBe("busy");

			const next = await send("answer while busy");
			expect(next.receipts[0]?.via).toBe("pulsar-next-turn");

			await hook("Stop", unbound, 0, cleanStop);
			expect(daemon.service.registry.get(id)?.status).toBe("idle");
			await until(
				() =>
					daemon.service.store.receipt(next.message.id, id)?.state ===
						"delivered" &&
					daemon.service.store.receipt(next.message.id, id)?.via ===
						"native-wake",
				2000,
			);
		} finally {
			host.close();
			mcp?.close();
			op.close();
			await daemon.stop();
			restoreEnv("HOME", origHome);
			cleanup();
		}
	},
	30_000,
);
