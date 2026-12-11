import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import pulsarExtension, { backgroundWork, endKind } from "../src/extension.ts";
import { pulsarRuntime } from "../src/lazy.ts";
import { socketPathFor } from "../src/paths.ts";
import { operator, startDaemon, until } from "./helpers.ts";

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

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const statusOf = (d: Daemon) =>
	d.service.registry.live().find((a) => a.pid === process.pid)?.status ?? null;

function fakeHost(jobPollMs = 20, opts: HostOpts = {}) {
	const handlers = new Map<string, Handler[]>(),
		jobs: Job[] = [];
	let idle = true;
	const ctx = {
		isIdle: () => idle,
		abort: () => {},
		getAsyncJobSnapshot: () => ({ running: [...jobs] }),
		agent: { kind: "main" },
	};
	const argv = process.argv;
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
		streaming: (on: boolean) => {
			idle = !on;
		},
		quit: () => fire("session_shutdown", { reason: "quit" }),
	};
}

function recordStatus(daemon: Daemon) {
	const seen: string[] = [],
		reg = daemon.service.registry,
		set = reg.setStatus.bind(reg);
	reg.setStatus = (agent, status) => {
		if (agent.pid === process.pid) seen.push(status);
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
	const { daemon, home, cleanup } = await startDaemon();
	const host = fakeHost(20, opts);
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
	const ctx = (running: Job[]) => ({
		getAsyncJobSnapshot: () => ({ running }),
	});
	expect([
		backgroundWork(ctx([{ type: "task" }, { type: "eval" }])),
		backgroundWork(ctx([{ type: "bash" }])),
		backgroundWork(undefined),
	]).toEqual([2, 0, 0]);
	expect([
		endKind({}),
		endKind({ willContinue: true }),
		endKind({ willContinue: true, awaitingAsyncWork: true }),
	]).toEqual(["ends", "continues", "awaits"]);
});

test.each(["pi", "omp"] as const)(
	"%s confirms push only after host accepts & keeps staged queue across restart",
	async (harness) => {
		const deliveries: Array<{
			as: string | undefined;
			accept: () => void;
			reject: (e: Error) => void;
		}> = [];
		const delivered: string[] = [];
		let acceptMode = true;
		await withDaemonHost(
			{
				omp: harness === "omp",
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
						const sent = await sender.call<{ message: { id: string } }>(
							"send",
							{ to: `agent:${target.id}`, body: priority, priority },
						);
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
							expect(d.as).toBe("followUp");
							d.reject(new Error("host unavailable"));
							await until(() => receipt()?.state === "queued");
						}
					}
					acceptMode = false;
					await host.fire("agent_start");
					await until(() => statusOf(daemon) === "busy");
					const staged = await sender.call<{ message: { id: string } }>(
						"send",
						{
							to: `agent:${target.id}`,
							body: "Keep staged",
							priority: "normal",
						},
					);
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
	},
);

test("pi session-switch push isolation, subagent busy hold & idle extension staged takeover", async () => {
	const delivered: string[] = [];
	await withDaemonHost(
		{
			sendMessage: (m) => {
				if (typeof m.content === "string") delivered.push(m.content);
			},
		},
		async ({ daemon, host }) => {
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
			} finally {
				sender.close();
			}
		},
	);

	await withDaemonHost({}, async ({ daemon, host }) => {
		await host.fire("session_start");
		await host.fire("agent_start");
		await until(() => statusOf(daemon) === "busy");
		host.jobs.push({ type: "task" });
		await host.fire("agent_settled");
		await pause(120);
		expect(statusOf(daemon)).toBe("busy");
		host.jobs.length = 0;
		await until(() => statusOf(daemon) === "idle");
	});

	const takeover: string[] = [];
	const fresh = fakeHost(20, { sendMessage: (m) => takeover.push(m.content) });
	await withDaemonHost({}, async ({ daemon, host }) => {
		const sender = await operator();
		try {
			await host.fire("session_start");
			await host.fire("agent_start");
			await until(() => statusOf(daemon) === "busy");
			const target = daemon.service.registry
				.live()
				.find((a) => a.pid === process.pid)!;
			const pending = await sender.call<{ message: { id: string } }>("send", {
				to: `agent:${target.id}`,
				body: "Staged for idle",
				priority: "normal",
			});
			await host.quit();
			await until(() => !daemon.service.sessions.extensionFor(target.id));
			await fresh.fire("session_start");
			await until(
				() =>
					daemon.service.store.receipt(pending.message.id, target.id)?.state ===
					"delivered",
			);
			expect(takeover).toHaveLength(1);
		} finally {
			await fresh.quit();
			sender.close();
		}
	});
});

describe("omp busy/idle & extension lifecycle", () => {
	const run = (
		steps: (host: ReturnType<typeof fakeHost>, seen: string[]) => Promise<void>,
		opts: HostOpts = {},
	) =>
		withDaemonHost({ omp: true, ...opts }, async ({ daemon, host }) => {
			await host.fire("session_start");
			await until(() => statusOf(daemon) !== null);
			const seen = recordStatus(daemon);
			await steps(host, seen);
			return { seen, final: statusOf(daemon) };
		});
	const settled = () => pause(60);

	test("multi-step, retry/compaction, subagents & bash/continue grace periods", async () => {
		expect(
			await run(async (host, now) => {
				await host.fire("agent_start");
				for (let i = 0; i < 2; i++) {
					await host.fire("turn_start", { turnIndex: i });
					await host.fire("tool_execution_start", { toolName: "bash" });
					await host.fire("tool_execution_end", { toolName: "bash" });
					await host.fire("turn_end", { turnIndex: i });
				}
				await settled();
				expect(now).toEqual(["busy"]);
				await host.fire("agent_end", { messages: [] });
				await settled();
			}),
		).toEqual({ seen: ["busy", "idle"], final: "idle" });

		expect(
			await run(async (host, now) => {
				await host.fire("agent_start");
				await host.fire("auto_retry_start", { attempt: 1 });
				await host.fire("agent_end", { messages: [], willContinue: true });
				await settled();
				await host.fire("agent_start");
				await host.fire("auto_compaction_start", {});
				await host.fire("agent_end", { messages: [], willContinue: true });
				await settled();
				await host.fire("agent_start");
				expect(now.includes("idle")).toBe(false);
				await host.fire("agent_end", { messages: [] });
				await settled();
			}),
		).toEqual({ seen: ["busy", "idle"], final: "idle" });

		const sub = {
			isIdle: () => true,
			getAsyncJobSnapshot: () => ({ running: [] }),
			agent: { kind: "sub" },
		};
		expect(
			await run(async (host) => {
				await host.fire("agent_start");
				await host.fire("agent_end", { messages: [], willContinue: true });
				for (const ev of [
					"session_start",
					"agent_start",
					"agent_end",
					"session_shutdown",
				])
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

		expect(
			await run(
				async (host, now) => {
					await host.fire("agent_start");
					await host.fire("agent_end", { messages: [], willContinue: true });
					await pause(60);
					expect(now).toEqual(["busy"]);
					await until(() => now.at(-1) === "idle");
				},
				{ continueGraceMs: 200 },
			),
		).toEqual({ seen: ["busy", "idle"], final: "idle" });
	});

	test("native child cannot steal parent connection & /new replaces instance cleanly", async () => {
		const child = fakeHost();
		await withDaemonHost({}, async ({ daemon, host: parent }) => {
			try {
				await parent.fire("session_start");
				const [agent] = daemon.service.registry.live(),
					before = daemon.service.sessions.extensionFor(agent!.id);
				await child.fire("session_start");
				const call = { toolName: "mcp_pulsar_send" };
				expect(await child.fire("tool_call", call)).toContainEqual(
					expect.objectContaining({ block: true }),
				);
				expect(await parent.fire("tool_call", call)).not.toContainEqual(
					expect.objectContaining({ block: true }),
				);
				expect(daemon.service.sessions.extensionFor(agent!.id)).toBe(before);
			} finally {
				await child.quit();
			}
		});

		const next = fakeHost();
		await withDaemonHost({}, async ({ daemon, host: old }) => {
			try {
				await old.fire("session_start");
				const parent = daemon.service.registry
					.live()
					.find((a) => a.pid === process.pid)!;
				const sessions = daemon.service.sessions,
					original = sessions.extensionFor(parent.id)!;
				await old.fire("session_shutdown", { reason: "new" });
				await next.fire("session_start");
				await until(() => original.closed.aborted);
				await pause(200);
				expect(sessions.forAgent(parent.id)).toHaveLength(1);
				expect(sessions.extensionFor(parent.id)).not.toBe(original);
			} finally {
				await next.quit();
			}
		});
	});
});
