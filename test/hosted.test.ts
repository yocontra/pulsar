import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RemoteHosted } from "../src/federation/hosted.ts";
import { HostedCatalog, hostedReport } from "../src/hosted/catalog.ts";
import {
	decodeHosted,
	hostedWriter,
	readHosted,
	viewHosted,
} from "../src/hosted/providers.ts";
import {
	HOSTED_PROVIDERS,
	type HostedObservation,
	type HostedProvider,
	type HostedWrite,
} from "../src/hosted/wire.ts";
import { HostedWrites } from "../src/hosted/writes.ts";
import type { PoolMachine } from "../src/service/pool.ts";
import { Store } from "../src/store.ts";
import { withTempDir } from "./helpers.ts";

const copilot = [
	{
		id: "abc-123",
		name: "Original task",
		state: "queued",
		updatedAt: "2026-11-23T00:00:00Z",
		pullRequestUrl: "https://github.com/example/repo/pull/1",
	},
];
const codex = {
	tasks: [
		{
			id: "abc-123",
			title: "Cloud task",
			status: "Ready",
			url: "https://chatgpt.com/codex/tasks/abc-123",
		},
	],
};
const cursor = {
	items: [
		{
			id: "bc-abc-123",
			name: "Cursor task",
			status: "IDLE",
			url: "https://cursor.com/agents/bc-abc-123",
		},
	],
};
const create: HostedWrite = {
	provider: "copilot",
	nonce: crypto.randomUUID(),
	action: "create",
	repo: "example/repo",
	prompt: "A synthetic task",
	ref: "main",
};

test("decodeHosted & RemoteHosted federation deduplication", async () => {
	const tasks = decodeHosted("copilot", copilot)!;
	expect([
		tasks[0]?.url,
		decodeHosted("codex", codex)?.[0]?.url,
		decodeHosted("cursor", cursor)?.[0]?.status,
		decodeHosted("copilot", [{ id: "../invalid" }]),
		decodeHosted("cursor", {
			items: [{ id: "bc-abc", url: "https://secret@cursor.com/agents/bc-abc" }],
		})?.[0]?.url,
	]).toEqual([
		"https://github.com/example/repo/pull/1/agent-sessions/abc-123",
		"https://chatgpt.com/codex/cloud/tasks/abc-123",
		"IDLE",
		null,
		null,
	]);

	let link: PoolMachine["link"] = "tailnet";
	const user = { kind: "human" as const, node: "phone", login: "operator" };
	const seen: HostedObservation = {
		provider: "copilot",
		state: "ready",
		observedAt: Date.now(),
		detail: null,
		tasks,
	};
	const remote = new RemoteHosted({
		machines: () => [{ machineId: "remote", name: "Remote", link, agents: 0 }],
		act: async (_, action, as) => {
			expect([action, as]).toEqual([{ op: "hosted.list" }, user]);
			return {
				ok: true,
				providers: [
					seen,
					{ ...seen, provider: "codex", tasks: decodeHosted("codex", codex)! },
				],
			};
		},
	});
	const local = {
		machineId: "local",
		name: "Local",
		state: "reachable" as const,
		providers: [{ ...seen, tasks: [{ ...tasks[0]!, title: "Current task" }] }],
	};
	expect((await remote.observe(user))[0]?.state).toBe("reachable");
	link = "asleep";
	const report = hostedReport([...(await remote.observe(user)), local]);
	expect(report.tasks).toHaveLength(2);
	expect(report.tasks.find((t) => t.provider === "copilot")).toMatchObject({
		id: "abc-123",
		title: "Current task",
		sources: [
			{ machineId: "remote", state: "offline" },
			{ machineId: "local", state: "reachable" },
		],
	});
	expect(
		(await remote.observe({ ...user, login: "new-owner" }))[0]?.providers,
	).toEqual([]);
});

test("HostedWrites idempotency, in-flight & catalog invalidation", async () => {
	await withTempDir("pulsar-hosted-test-", async (dir) => {
		const file = join(dir, "db");
		let [store, calls] = [new Store(file), 0];
		const writer: typeof hostedWriter = async () => async () => {
			calls++;
			throw new Error("connection dropped after submit");
		};
		try {
			expect(
				await new HostedWrites(store, writer).run("owner", create),
			).toEqual({ state: "unknown" });
			store.close();
			store = new Store(file);
			const restarted = new HostedWrites(store, writer);
			expect([
				await restarted.run("owner", create),
				await restarted.run("Owner", {
					...create,
					repo: "EXAMPLE/Repo",
					nonce: crypto.randomUUID(),
				}),
				calls,
			]).toEqual([{ state: "unknown" }, { state: "unknown" }, 1]);
			await expect(
				restarted.run("owner", { ...create, prompt: "Another prompt" }),
			).rejects.toMatchObject({ code: "conflict" });
			expect(
				store
					.metaByPrefix("hosted:")
					.some((r) => r.value.includes(create.prompt)),
			).toBe(false);
		} finally {
			store.close();
		}
	});

	const mem = new Store(":memory:");
	const accepted = { state: "accepted", id: "abc-123" } as const;
	const [done, started, actions] = [
		Promise.withResolvers<typeof accepted>(),
		Promise.withResolvers<void>(),
		[] as string[],
	];
	const writes = new HostedWrites(
		mem,
		async () => async () => {
			started.resolve();
			return done.promise;
		},
		(p) => actions.push(p),
	);
	const check = (nonce: string, owner = "owner") =>
		writes.run(owner, { action: "receipt", nonce });
	try {
		expect(await check(create.nonce)).toEqual({ state: "not-found" });
		const first = writes.run("owner", create);
		await started.promise;
		const dup = { ...create, nonce: crypto.randomUUID() };
		expect(await writes.run("owner", dup)).toEqual({ state: "unknown" });
		done.resolve(accepted);
		expect([
			await first,
			await check(dup.nonce),
			await check(create.nonce, "other"),
			actions,
		]).toEqual([accepted, accepted, { state: "not-found" }, ["copilot"]]);
	} finally {
		mem.close();
	}

	const catCalls: HostedProvider[] = [];
	const older = Promise.withResolvers<Awaited<ReturnType<typeof readHosted>>>();
	const tasks = decodeHosted("copilot", copilot)!;
	const catalog = new HostedCatalog(async (p) => {
		catCalls.push(p);
		if (p === "copilot" && catCalls.length === 1) return older.promise;
		return { state: "ready", tasks: p === "copilot" ? tasks : [] };
	});
	const p1 = catalog.observe();
	catalog.invalidate("copilot");
	expect((await catalog.observe())[0]?.tasks).toEqual(tasks);
	older.resolve({ state: "ready", tasks: [] });
	await p1;
	expect([(await catalog.observe())[0]?.tasks, catCalls]).toEqual([
		tasks,
		[...HOSTED_PROVIDERS, "copilot"],
	]);
});

test("CLI copilot adapter & Cursor HTTP origin/409 handling", async () => {
	await withTempDir("pulsar-hosted-cli-", async (dir) => {
		const prev = process.env.PATH;
		process.env.PATH = dir;
		try {
			await writeFile(
				join(dir, "gh"),
				`#!${process.execPath}\nconst a=process.argv.slice(2);\nif(a[1]==="list")console.log(${JSON.stringify(JSON.stringify(copilot))});else console.log("https://github.com/example/repo/pull/1/agent-sessions/abc-123");`,
				{ mode: 0o700 },
			);
			expect(await readHosted("copilot")).toMatchObject({
				state: "ready",
				tasks: [{ id: "abc-123" }],
			});
			expect(await (await hostedWriter("copilot"))!(create)).toMatchObject({
				state: "accepted",
				id: "abc-123",
			});
		} finally {
			if (prev === undefined) delete process.env.PATH;
			else process.env.PATH = prev;
		}
	});

	const [prior, origFetch] = [process.env.CURSOR_API_KEY, globalThis.fetch];
	process.env.CURSOR_API_KEY = "fake-key";
	const [agent, run] = [
		cursor.items[0]!,
		{ id: "run-123", agentId: cursor.items[0]!.id },
	];
	let rejectFollowUp = false;
	globalThis.fetch = (async (url, options) => {
		expect(options?.headers).toEqual(
			expect.objectContaining({ Authorization: "Bearer fake-key" }),
		);
		expect(options?.redirect).toBe("error");
		if (options?.method !== "POST") return Response.json(cursor);
		if (url === "https://api.cursor.com/v1/agents")
			return Response.json({ agent, run });
		return rejectFollowUp
			? Response.json({ error: "agent_busy" }, { status: 409 })
			: Response.json({ run });
	}) as typeof globalThis.fetch;
	const store = new Store(":memory:");
	try {
		expect(await readHosted("cursor")).toMatchObject({
			state: "ready",
			tasks: [{ id: agent.id }],
		});
		expect(
			await (await hostedWriter("cursor"))!({
				...create,
				provider: "cursor",
				ref: "main",
			}),
		).toMatchObject({ state: "accepted", id: agent.id, runId: run.id });
		rejectFollowUp = true;
		const req = {
			provider: "cursor",
			action: "follow-up",
			id: agent.id,
			prompt: create.prompt,
			nonce: crypto.randomUUID(),
		} as const;
		const writes = new HostedWrites(store);
		expect(await writes.run("operator", req)).toEqual({
			state: "rejected",
			status: 409,
		});
		rejectFollowUp = false;
		expect(await writes.run("operator", req)).toEqual({
			state: "rejected",
			status: 409,
		});
		expect(
			await writes.run("operator", { ...req, nonce: crypto.randomUUID() }),
		).toMatchObject({ state: "accepted", id: agent.id });
	} finally {
		store.close();
		globalThis.fetch = origFetch;
		if (prior === undefined) delete process.env.CURSOR_API_KEY;
		else process.env.CURSOR_API_KEY = prior;
	}
});

test("claude-managed list, view, create, follow-up & explicit opt-in", async () => {
	const origFetch = globalThis.fetch;
	const saved = {
		ANTHROPIC_MANAGED_AGENTS_API_KEY:
			process.env.ANTHROPIC_MANAGED_AGENTS_API_KEY,
		ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
		PULSAR_CLAUDE_MANAGED: process.env.PULSAR_CLAUDE_MANAGED,
	};
	process.env.ANTHROPIC_MANAGED_AGENTS_API_KEY = "sk-ant-managed";
	delete process.env.PULSAR_CLAUDE_MANAGED;

	const seen: { url: string; method: string }[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		seen.push({ url, method });
		if (url.startsWith("https://api.anthropic.com/v1/sessions")) {
			expect(headers.get("anthropic-beta")).toBe("managed-agents-2026-04-01");
			if (url.endsWith("/events") && method === "POST")
				return Response.json({ events: [] });
			if (method === "POST") return Response.json({ id: "ses_1" });
			if (url.endsWith("/ses_1"))
				return Response.json({
					id: "ses_1",
					title: "Managed run",
					status: "idle",
					agent: { id: "agent_1" },
					environment_id: "env_1",
					updated_at: "2026-12-01T10:00:00Z",
				});
			return Response.json({
				data: [
					{
						id: "ses_1",
						title: "Managed run",
						status: "idle",
						agent: "agent_1",
						environment_id: "env_1",
						updated_at: "2026-12-01T10:00:00Z",
					},
				],
				next_page: "next-claude",
			});
		}
		throw new Error(`Unexpected URL: ${url}`);
	}) as typeof globalThis.fetch;

	try {
		expect(await readHosted("claude-managed")).toMatchObject({
			state: "ready",
			nextCursor: "next-claude",
			tasks: [{ id: "ses_1", context: "agent_1", url: null }],
		});
		expect(
			await (await hostedWriter("claude-managed"))!({
				nonce: crypto.randomUUID(),
				provider: "claude-managed",
				action: "create",
				agent: "agent_1",
				environment: "env_1",
				prompt: "Start work",
			}),
		).toEqual({ state: "accepted", id: "ses_1" });
		expect(
			await (await hostedWriter("claude-managed"))!({
				nonce: crypto.randomUUID(),
				provider: "claude-managed",
				action: "follow-up",
				id: "ses_1",
				prompt: "Continue",
			}),
		).toEqual({ state: "accepted", id: "ses_1" });
		expect(await viewHosted("claude-managed", "ses_1")).toMatchObject({
			id: "ses_1",
			canFollowUp: true,
		});
		expect(seen.length).toBe(4);

		// Bare ANTHROPIC_API_KEY without opt-in must not activate claude-managed.
		delete process.env.ANTHROPIC_MANAGED_AGENTS_API_KEY;
		process.env.ANTHROPIC_API_KEY = "sk-ant-ordinary";
		expect(await readHosted("claude-managed")).toEqual({
			state: "unavailable",
			detail: "not-configured",
		});
	} finally {
		globalThis.fetch = origFetch;
		for (const [key, val] of Object.entries(saved)) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
	}
});
