import { afterEach, describe, expect, test } from "bun:test";
import { definePlugin, POOL } from "../src/plugin-sdk.ts";
import { CompositePool, type PoolView } from "../src/service/pool.ts";
import type { Agent, Message } from "../src/types.ts";
import { startDaemon } from "./helpers.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function makeAgent(id: string, name: string): Agent {
	return {
		id,
		name,
		harness: "claude",
		cwd: "/tmp",
		project: "demo",
		branch: "main",
		tags: [],
		status: "idle",
		model: null,
		activity: null,
		inbound: "accept",
		registered: true,
		reach: "pull",
		pid: null,
		sessionId: id,
		machine: name,
		lastSeen: Date.now(),
		createdAt: Date.now(),
		meta: {},
	};
}

function makeFakePool(
	id: string,
	machineId: string,
	machineName: string,
	agent: Agent,
): PoolView & { calls: string[] } {
	const calls: string[] = [];
	const pool: PoolView & { calls: string[] } = {
		calls,
		machineId,
		agents: () => [agent],
		get: (address) => (address === agent.id ? agent : undefined),
		needsYou: () => null,
		wake: () => null,
		hasTranscript: () => true,
		statusSince: () => 123,
		canStop: () => false,
		stopOptions: async (address) => {
			calls.push(`${id}:stopOptions:${address}`);
			return { ok: true };
		},
		stopAgent: async (address) => {
			calls.push(`${id}:stopAgent:${address}`);
			return { ok: true };
		},
		machines: () => [
			{
				machineId,
				name: machineName,
				link: "tailnet",
				agents: 1,
			},
		],
		machine: (mid) =>
			mid === machineId
				? { machineId, name: machineName, link: "tailnet", agents: 1 }
				: undefined,
		version: () => 1,
		enqueue: (mid) => {
			calls.push(`${id}:enqueue:${mid}`);
			return { state: "queued", detail: id, via: "pool" };
		},
		ask: async () => ({
			answers: [{ machineId, response: { matches: [], summary: id } as never }],
			missing: [`missing-${id}`],
		}),
		searchMessages: async () => ({
			answers: [{ machineId, hits: [] }],
			missing: [`m-${id}`],
		}),
		transcripts: {
			page: async (address) => {
				calls.push(`${id}:transcript:${address}`);
				return { entries: [], nextCursor: null, live: true } as never;
			},
			image: async () => ({
				mediaType: "image/png",
				data: Buffer.from(id),
			}),
			subscribe: () => () => {},
		},
		approvals: {
			approval: (aid) =>
				aid.startsWith(`${id}-`) ? ({ id: aid } as never) : null,
			pendingFor: () => [],
			options: async (_as, aid) => {
				calls.push(`${id}:approvalOptions:${aid}`);
				return { options: {} };
			},
			decide: async (_as, aid) => {
				calls.push(`${id}:approvalDecide:${aid}`);
				return { ok: true } as never;
			},
		},
		terminals: {
			list: async () => [{ id: `${id}-t1` } as never],
			poll: async (mid) => {
				calls.push(`${id}:termPoll:${mid}`);
				return {
					terminal: { id: `${id}-t1` } as never,
					chunk: "",
					cursor: 0,
					alive: true,
					exitCode: null,
				};
			},
			write: async () => {},
			resize: async () => {},
			close: async () => {},
		},
		sender: () => null,
		actingOptions: async (mid) => {
			calls.push(`${id}:actingOptions:${mid}`);
			return { pool: id };
		},
		acting: async (mid) => {
			calls.push(`${id}:acting:${mid}`);
			return { pool: id };
		},
		machineIdOf: (name) => (name === machineName ? machineId : null),
	};
	return pool;
}

describe("CompositePool", () => {
	test("aggregates multiple pools and routes calls by machineId ownership and prefix", async () => {
		const meshAgent = makeAgent("mesh1/a1", "Mesh Agent");
		const sshAgent = makeAgent("ssh:box1/s1", "SSH Agent");
		const meshPool = makeFakePool("mesh", "mesh1", "desktop", meshAgent);
		const sshPool = makeFakePool("ssh", "ssh:box1", "devbox", sshAgent);

		const comp = new CompositePool([
			{ id: "mesh", pool: meshPool },
			{ id: "ssh", pool: sshPool },
		]);

		expect(comp.agents().map((a) => a.id)).toEqual(["mesh1/a1", "ssh:box1/s1"]);
		expect(comp.machines().map((m) => m.machineId)).toEqual([
			"mesh1",
			"ssh:box1",
		]);
		expect(comp.version()).toBe(2);
		expect(comp.machineIdOf("desktop")).toBe("mesh1");
		expect(comp.machineIdOf("devbox")).toBe("ssh:box1");

		const msg = { id: "m1" } as Message;
		expect(
			comp.enqueue("mesh1", msg, meshAgent, false, [meshAgent]).detail,
		).toBe("mesh");
		expect(
			comp.enqueue("ssh:box1", msg, sshAgent, false, [sshAgent]).detail,
		).toBe("ssh");
		expect(
			comp.enqueue("ssh:unknown", msg, sshAgent, false, [sshAgent]).detail,
		).toBe("ssh");

		await comp.transcripts.page("mesh1/a1", null);
		await comp.transcripts.page("ssh:box1/s1", null);
		expect(meshPool.calls).toContain("mesh:transcript:mesh1/a1");
		expect(sshPool.calls).toContain("ssh:transcript:ssh:box1/s1");

		await comp.approvals.options(
			{ kind: "human", login: "me", node: "n", verified: true },
			"ssh-ap1",
			"allow-once",
			null,
			null,
		);
		expect(sshPool.calls).toContain("ssh:approvalOptions:ssh-ap1");

		const askRes = await comp.ask({ question: "hi" });
		expect(askRes.answers).toHaveLength(2);
		expect(askRes.missing).toEqual(["missing-mesh", "missing-ssh"]);

		const terms = await comp.terminals.list("me");
		expect(terms).toHaveLength(2);
		await comp.terminals.poll("ssh:box1", "t1", 0, "me");
		expect(sshPool.calls).toContain("ssh:termPoll:ssh:box1");

		expect(comp.delete("ssh")).toBe(true);
		expect(comp.version()).toBe(2); // -1 pool version + 1 changeCounter
		expect(comp.machines().map((m) => m.machineId)).toEqual(["mesh1"]);
	});

	test("PulsarService promotes single POOL to CompositePool and tears down cleanly", async () => {
		const meshAgent = makeAgent("mesh-m1/a1", "Mesh Agent");
		const sshAgent = makeAgent("ssh:srv/a2", "SSH Agent");
		const meshPool = makeFakePool("mesh", "mesh-m1", "mac", meshAgent);
		const sshPool = makeFakePool("ssh", "ssh:srv", "linux", sshAgent);

		const meshStub = definePlugin({
			id: "mesh",
			daemon(ctx) {
				ctx.contribute(POOL, meshPool);
			},
		});
		const sshStub = definePlugin({
			id: "ssh",
			daemon(ctx) {
				ctx.contribute(POOL, sshPool);
			},
		});

		const d = await startDaemon({
			http: false,
			plugins: {
				disableBuiltins: ["web", "ports", "artifacts"],
				builtinLoader: async (id) => {
					if (id === "mesh") return meshStub;
					if (id === "ssh") return sshStub;
					throw new Error(`unexpected ${id}`);
				},
			},
		});
		cleanups.push(async () => {
			await d.daemon.stop();
			d.cleanup();
		});

		// Both mesh and ssh active -> CompositePool
		expect(d.daemon.service.registry.pool).toBeInstanceOf(CompositePool);
		expect(
			d.daemon.service.registry.pool
				?.machines()
				.map((m) => m.machineId)
				.sort(),
		).toEqual(["mesh-m1", "ssh:srv"]);

		// Disabling ssh falls back cleanly to exact single mesh pool
		await d.daemon.plugins.disable("ssh");
		expect(d.daemon.service.registry.pool).toBe(meshPool);

		// Disabling mesh clears pool cleanly
		await d.daemon.plugins.disable("mesh");
		expect(d.daemon.service.registry.pool).toBeNull();
	});
});
