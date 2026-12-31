import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import pulsarExtension, { backgroundWork, endKind } from "../src/extension.ts";
import { pulsarRuntime } from "../src/lazy.ts";
import { socketPathFor } from "../src/paths.ts";
import { readFrames, writeFrame } from "../src/rpc.ts";
import { operator, restoreEnv, startDaemon, until } from "./helpers.ts";

setDefaultTimeout(20_000);
type Job = { type: string };
// biome-ignore lint/suspicious/noExplicitAny: a fake host context
type Handler = (e: unknown, c: any) => unknown;
type HostOpts = {
	omp?: boolean;
	continueGraceMs?: number;
	bashGraceMs?: number;
	sendMessage?: Parameters<typeof pulsarExtension>[0]["sendMessage"];
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms)),
	statusOf = (d: Daemon) =>
		d.service.registry.live().find((a) => a.pid === process.pid)?.status ??
		null;

function fakeHost(jobPollMs = 20, opts: HostOpts = {}) {
	const handlers = new Map<string, Handler[]>(),
		jobs: Job[] = [];
	let idle = true;
	const ctx = {
			isIdle: () => idle,
			abort: () => {},
			getAsyncJobSnapshot: () => ({ running: [...jobs] }),
			agent: { kind: "main" },
		},
		argv = process.argv;
	if (opts.omp) process.argv = [...argv, "/usr/local/bin/omp"];
	try {
		pulsarExtension(
			{
				on: (e, fn) => handlers.set(e, [...(handlers.get(e) ?? []), fn]),
				sendMessage: opts.sendMessage ?? (() => {}),
			},
			{
				jobPollMs,
				continueGraceMs: opts.continueGraceMs,
				bashGraceMs: opts.bashGraceMs,
			},
		);
	} finally {
		process.argv = argv;
	}
	const fire = async (
		event: string,
		payload: unknown = {},
		as: unknown = ctx,
	) => {
		if (event === "agent_start") idle = false;
		if (event === "agent_settled" || event === "agent_end") idle = true;
		const out = [];
		for (const fn of handlers.get(event) ?? []) out.push(await fn(payload, as));
		return out;
	};
	return {
		jobs,
		fire,
		quit: () => fire("session_shutdown", { reason: "quit" }),
	};
}

function recordStatus(daemon: Daemon) {
	const seen: string[] = [],
		reg = daemon.service.registry,
		set = reg.setStatus.bind(reg);
	reg.setStatus = (agent, status) => {
		if (agent.pid === process.pid && seen.at(-1) !== status) seen.push(status);
		set(agent, status);
	};
	return seen;
}

async function withDaemonHost<T>(
	opts: HostOpts,
	fn: (ctx: {
		daemon: Daemon;
		home: string;
		host: ReturnType<typeof fakeHost>;
	}) => Promise<T>,
) {
	const { daemon, home, cleanup } = await startDaemon(),
		host = fakeHost(20, opts);
	try {
		return await fn({ daemon, home, host });
	} finally {
		await host.quit();
		await daemon.stop();
		cleanup();
	}
}

test("embedded ACP, pulsarRuntime, backgroundWork & endKind unit checks", () => {
	const argv = process.argv,
		old = process.env.PULSAR_ACP_IDENTITY;
	try {
		process.argv = ["bun", "/$bunfs/root/omp-darwin-arm64", "acp"];
		process.env.PULSAR_ACP_IDENTITY = "/private/identity";
		pulsarExtension({
			sendMessage: () => {},
			on: () => {
				throw new Error("registered duplicate native extension");
			},
		});
		expect([
			pulsarRuntime("/some/omp", process.argv[1]),
			pulsarRuntime("/some/bun", "/some/cli.ts"),
		]).toEqual(["node", "/some/bun"]);
	} finally {
		process.argv = argv;
		if (old === undefined) delete process.env.PULSAR_ACP_IDENTITY;
		else process.env.PULSAR_ACP_IDENTITY = old;
	}
	expect([
		backgroundWork({
			getAsyncJobSnapshot: () => ({
				running: [{ type: "task" }, { type: "eval" }],
			}),
		}),
		backgroundWork({
			getAsyncJobSnapshot: () => ({ running: [{ type: "bash" }] }),
		}),
		endKind({}),
		endKind({ willContinue: true }),
		endKind({ willContinue: true, awaitingAsyncWork: true }),
	]).toEqual([2, 0, "ends", "continues", "awaits"]);
});

test("omp confirms push only after host accepts & keeps staged queue across restart", async () => {
	const deliveries: Array<{
			as: string | undefined;
			accept: () => void;
			reject: (e: Error) => void;
		}> = [],
		delivered: string[] = [];
	let acceptMode = true;
	await withDaemonHost(
		{
			omp: true,
			sendMessage: (m, options) =>
				acceptMode
					? new Promise<void>((accept, reject) =>
							deliveries.push({ as: options?.deliverAs, accept, reject }),
						)
					: void delivered.push(String(m.content)),
		},
		async ({ daemon, home, host }) => {
			const sender = await operator();
			let next: Daemon | null = null;
			try {
				await host.fire("session_start");
				await host.fire("agent_start");
				await until(() => statusOf(daemon) === "busy");
				const target = daemon.service.registry
					.live()
					.find((a) => a.pid === process.pid)!;
				for (const priority of ["urgent", "normal"]) {
					const sent = await sender.call<{ message: { id: string } }>("send", {
						to: `agent:${target.id}`,
						body: priority,
						priority,
					});
					const receipt = () =>
						daemon.service.store.receipt(sent.message.id, target.id);
					if (priority === "normal") {
						expect(receipt()?.state).toBe("queued");
						await host.fire("agent_settled");
					}
					await until(() => deliveries.length > 0);
					const d = deliveries.shift()!;
					expect(receipt()?.state).toBe("sent");
					if (priority === "urgent") {
						expect(d.as).toBe("steer");
						d.accept();
						await until(() => receipt()?.state === "delivered");
					} else {
						expect(d.as).toBe("steer");
						d.reject(new Error("host unavailable"));
						await until(() => receipt()?.state === "queued");
					}
				}
				acceptMode = false;
				await host.fire("agent_start");
				await until(() => statusOf(daemon) === "busy");
				const staged = await sender.call<{ message: { id: string } }>("send", {
					to: `agent:${target.id}`,
					body: "Keep staged",
					priority: "normal",
				});
				const rcpt = (d: Daemon) =>
					d.store.receipt(staged.message.id, target.id);
				expect(rcpt(daemon)).toMatchObject({
					state: "queued",
					via: "pulsar-next-turn",
				});
				await daemon.stop();
				next = new Daemon({
					socket: socketPathFor(home),
					db: join(home, "pulsar.db"),
					scan: false,
					remote: { mode: "off" },
				});
				expect(await next.start()).toBe(true);
				await until(() => statusOf(next!) === "busy", 5000);
				await host.fire("agent_settled");
				await until(() => rcpt(next!)?.state === "delivered");
				expect(delivered.some((m) => m.includes("Keep staged"))).toBe(true);
			} finally {
				sender.close();
				await next?.stop();
			}
		},
	);
});

test("pi session-switch push isolation, subagent busy hold & idle extension staged takeover", async () => {
	const delivered: string[] = [],
		takeover: string[] = [];
	await withDaemonHost(
		{
			sendMessage: (m) =>
				typeof m.content === "string" && void delivered.push(m.content),
		},
		async ({ daemon, host }) => {
			const fresh = fakeHost(20, {
				sendMessage: (m) => takeover.push(m.content),
			});
			const sender = await operator();
			let active = "conversation-a";
			const ctx = {
				isIdle: () => true,
				sessionManager: { getSessionId: () => active },
			};
			try {
				await host.fire("session_start", {}, ctx);
				const id = `pi:pid:${process.pid}`,
					agent = () => daemon.service.registry.get(id);
				await until(() => agent()?.meta.resumeKey === "pi:conversation-a");
				active = "conversation-b";
				const sent = await sender.call<{ message: { id: string } }>("send", {
					to: `agent:${id}`,
					body: "for conversation A",
					priority: "urgent",
				});
				const receipt = () => daemon.service.store.receipt(sent.message.id, id);
				await until(
					() => receipt()?.detail?.includes("addressed conversation") === true,
				);
				expect([receipt()?.state, agent()?.meta.resumeKey, delivered]).toEqual([
					"queued",
					"pi:conversation-b",
					[],
				]);
				active = "conversation-a";
				await host.fire("session_switch", {}, ctx);
				await until(() => receipt()?.state === "delivered");
				expect(delivered).toEqual([
					expect.stringContaining("for conversation A"),
				]);

				await host.fire("agent_start");
				await until(() => statusOf(daemon) === "busy");
				host.jobs.push({ type: "task" });
				await host.fire("agent_settled");
				await pause(80);
				expect(statusOf(daemon)).toBe("busy");
				host.jobs.length = 0;
				await until(() => statusOf(daemon) === "idle");
				await host.fire("agent_start");
				await until(() => statusOf(daemon) === "busy");
				const pending = await sender.call<{ message: { id: string } }>("send", {
					to: `agent:${id}`,
					body: "Staged for idle",
					priority: "normal",
				});
				await host.quit();
				await until(() => !daemon.service.sessions.extensionFor(id));
				await fresh.fire("session_start", {}, ctx);
				await until(
					() =>
						daemon.service.store.receipt(pending.message.id, id)?.state ===
						"delivered",
				);
				expect(takeover).toHaveLength(1);
			} finally {
				await fresh.quit();
				sender.close();
			}
		},
	);
});

for (const omp of [true, false])
	test(`${omp ? "omp" : "pi"} takes a queued message at its prompt while background tasks still run`, async () => {
		const delivered: string[] = [];
		await withDaemonHost(
			{ omp, sendMessage: (m) => void delivered.push(String(m.content)) },
			async ({ daemon, host }) => {
				const sender = await operator();
				const id = `${omp ? "omp" : "pi"}:pid:${process.pid}`;
				const send = async (body: string) =>
					(
						await sender.call<{ message: { id: string } }>("send", {
							to: `agent:${id}`,
							body,
							priority: "normal",
						})
					).message.id;
				const state = (m: string) => daemon.service.store.receipt(m, id)?.state;
				try {
					await host.fire("session_start");
					await host.fire("agent_start");
					await until(() => statusOf(daemon) === "busy");
					const during = await send("sent during the turn");
					await pause(60);
					expect([state(during), delivered]).toEqual(["queued", []]);

					host.jobs.push({ type: "task" });
					await host.fire(omp ? "agent_end" : "agent_settled", {
						messages: [],
					});
					await until(() => state(during) === "delivered");
					expect(statusOf(daemon)).toBe("busy");

					const parked = await send("sent at the prompt");
					await until(() => state(parked) === "delivered");
					expect(delivered).toHaveLength(2);

					await host.fire("agent_start");
					await pause(60);
					const next = await send("sent during the next turn");
					await pause(60);
					expect(state(next)).toBe("queued");
				} finally {
					sender.close();
				}
			},
		);
	});

describe("omp busy/idle & extension lifecycle", () => {
	const run = (
			steps: (
				host: ReturnType<typeof fakeHost>,
				seen: string[],
			) => Promise<void>,
			opts: HostOpts = {},
		) =>
			withDaemonHost({ omp: true, ...opts }, async ({ daemon, host }) => {
				await host.fire("session_start");
				await until(() => statusOf(daemon) !== null);
				const seen = recordStatus(daemon);
				await steps(host, seen);
				return { seen, final: statusOf(daemon) };
			}),
		settled = () => pause(60);

	test("retry/compaction, subagents & continue grace period", async () => {
		const sub = {
			isIdle: () => true,
			getAsyncJobSnapshot: () => ({ running: [] }),
			agent: { kind: "sub" },
		};
		expect(
			await run(async (host, now) => {
				await host.fire("agent_start");
				await host.fire("auto_retry_start", { attempt: 1 });
				await host.fire("agent_end", { messages: [], willContinue: true });
				await settled();
				await host.fire("agent_start");
				expect(now.includes("idle")).toBe(false);
				await host.fire("agent_end", { messages: [] });
				await settled();
				expect(now).toEqual(["busy", "idle"]);
				now.length = 0;
				await host.fire("agent_start");
				await host.fire("agent_end", { messages: [], willContinue: true });
				for (const ev of ["session_start", "agent_end"])
					await host.fire(ev, { messages: [] }, sub);
				await settled();
			}),
		).toEqual({ seen: ["busy"], final: "busy" });

		expect(
			await run(
				async (host, now) => {
					await host.fire("agent_start");
					host.jobs.push({ type: "bash" });
					await host.fire("agent_end", {
						messages: [],
						willContinue: true,
						awaitingAsyncWork: true,
					});
					await pause(60);
					expect(now).toEqual(["busy"]);
					await until(() => now.at(-1) === "idle");
				},
				{ bashGraceMs: 200 },
			),
		).toEqual({ seen: ["busy", "idle"], final: "idle" });
	});

	test("native child cannot steal parent connection & /new replaces instance cleanly", async () => {
		const child = fakeHost(),
			next = fakeHost();
		await withDaemonHost({}, async ({ daemon, host: parent }) => {
			try {
				await parent.fire("session_start");
				const [agent] = daemon.service.registry.live(),
					sessions = daemon.service.sessions,
					original = sessions.extensionFor(agent!.id)!,
					call = { toolName: "mcp_pulsar_send" };
				await child.fire("session_start");
				expect(await child.fire("tool_call", call)).toContainEqual(
					expect.objectContaining({ block: true }),
				);
				expect([
					await parent.fire("tool_call", call),
					sessions.extensionFor(agent!.id),
				]).toEqual([
					expect.not.arrayContaining([
						expect.objectContaining({ block: true }),
					]),
					original,
				]);
				await parent.fire("session_shutdown", { reason: "new" });
				await next.fire("session_start");
				await until(() => original.closed.aborted);
				await pause(150);
				expect(sessions.forAgent(agent!.id)).toHaveLength(1);
				expect(sessions.extensionFor(agent!.id)).not.toBe(original);
			} finally {
				await child.quit();
				await next.quit();
			}
		});
	});
});

for (const omp of [false, true]) {
	test(`${omp ? "omp" : "pi"} starts an idle turn for normal delivery and leaves FYI in the inbox`, async () => {
		const pushes: unknown[] = [];
		await withDaemonHost(
			{
				omp,
				sendMessage: (_, opts) => {
					pushes.push(opts);
				},
			},
			async ({ daemon, host }) => {
				const sender = await operator();
				try {
					await host.fire("session_start");
					await until(() => statusOf(daemon) === "idle");
					const target = daemon.service.registry
						.live()
						.find((a) => a.pid === process.pid)!;
					const send = (priority: string) =>
						sender.call<{ message: { id: string } }>("send", {
							to: `agent:${target.id}`,
							body: priority,
							priority,
						});
					const quiet = await send("fyi");
					const normal = await send("normal");
					await until(
						() =>
							daemon.store.receipt(normal.message.id, target.id)?.state ===
							"delivered",
					);
					expect(pushes).toEqual([{ triggerTurn: true, deliverAs: "steer" }]);
					expect(daemon.store.getMessage(normal.message.id)?.priority).toBe(
						"normal",
					);
					expect(daemon.store.receipt(quiet.message.id, target.id)?.state).toBe(
						"queued",
					);
				} finally {
					sender.close();
				}
			},
		);
	});
}

test("reconnects again when the daemon goes away while a reconnect finishes", async () => {
	const home = mkdtempSync(join(tmpdir(), "pulsar-test-"));
	const previous = process.env.PULSAR_HOME;
	process.env.PULSAR_HOME = home;
	const sockets: Socket[] = [];
	const bound: number[] = [];
	const server = createServer((socket) => {
		const n = sockets.push(socket);
		socket.on("error", () => {});
		readFrames(socket, (frame) => {
			if (!("method" in frame)) return;
			// The second connection closes after hello, before set_status is answered.
			if (frame.method === "set_status" && n === 2) return socket.destroy();
			writeFrame(socket, {
				id: frame.id,
				result: frame.method === "hello" ? { agent: { id: "a1" } } : {},
			});
			if (frame.method === "set_status") bound.push(n);
		});
	});
	await new Promise<void>((r) => server.listen(socketPathFor(home), r));
	const host = fakeHost();
	try {
		await host.fire("session_start");
		await until(() => bound.includes(1));
		sockets[0]!.destroy();
		await until(() => sockets.length >= 2, 5000);
		await until(() => bound.includes(3), 5000);
	} finally {
		await host.quit();
		for (const s of sockets) s.destroy();
		server.close();
		restoreEnv("PULSAR_HOME", previous);
		rmSync(home, { recursive: true, force: true });
	}
});
