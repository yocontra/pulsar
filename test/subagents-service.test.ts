import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { claudeSessionDir } from "../src/harnesses/claude-subagents.ts";
import { driverFor } from "../src/harnesses/index.ts";
import type { FoundSubagent, HarnessDriver } from "../src/harnesses/types.ts";
import type {
	AgentRow,
	AgentsPage,
	SubagentList,
	SubagentRow,
	TreeNode,
} from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { DONE_KEEP_MS } from "../src/service/subagents.ts";
import { Store } from "../src/store.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { g } from "./git-repo.ts";
import { restoreEnv, until } from "./helpers.ts";
import { createHttpRig, openSse } from "./http-harness.ts";
import {
	agentRecord,
	rec,
	writeClaudeSub,
	writeClaudeTeam,
} from "./subagent-fixtures.ts";

const SESSION = "0000cccc-1111-4222-8333-444455556666";
const CWD = "/work/subs";
const savedConfig = process.env.CLAUDE_CONFIG_DIR;
let rig: Awaited<ReturnType<typeof createHttpRig>>;
let dir: string;
let store: Store;
let service: PulsarService;
let lead: Agent;
let sessionDir: string;

const enc = encodeURIComponent;
const getJson = <T>(path: string) => rig.json<T>(path);
const postJson = <T = unknown>(path: string, body: unknown) =>
	rig.post<T>(path, body);

beforeAll(async () => {
	rig = await createHttpRig({
		prefix: "subagents-svc",
		tempDir: true,
		service: (d) => {
			process.env.CLAUDE_CONFIG_DIR = join(d!, "claude");
			return { transcripts: { pollMs: 20 } };
		},
		http: { hub: { coalesceMs: 30 } },
	});
	dir = rig.dir!;
	store = rig.store;
	service = rig.service;
	service.start();
	lead = rig.seedAgent({
		harness: "claude",
		sessionId: SESSION,
		cwd: CWD,
		project: "subs",
		tags: ["project:subs"],
		name: "lead",
		status: "busy",
	});
	sessionDir = claudeSessionDir(CWD, SESSION)!;
	const now = Date.now();
	writeClaudeSub(
		sessionDir,
		"a1",
		{
			agentType: "Explore",
			description: "Map the code",
			toolUseId: "toolu_a1",
			finished: true,
		},
		{ mtime: now - 30_000 },
	);
	writeClaudeSub(
		sessionDir,
		"a2",
		{
			agentType: "general-purpose",
			description: "Write tests",
			toolUseId: "toolu_a2",
		},
		{ mtime: now },
	);
});

afterAll(async () => {
	await rig.close();
	restoreEnv("CLAUDE_CONFIG_DIR", savedConfig);
});

describe("subagents are not agents", () => {
	test("child records and transcript links use each declared worktree and actual model", async () => {
		const cwd = join(dir, "child worktree");
		g(dir, "init", "-qb", "task/current", cwd);
		const folder = claudeSessionDir(CWD, "feed1234")!;
		const scratch = new Store(join(dir, "worktrees.db"));
		const local = new PulsarService({ store: scratch, scan: false });
		const parent = local.registry.upsert({
			...lead,
			harness: "claude",
			sessionId: "feed1234",
			cwd: CWD,
			branch: "main",
			status: "busy",
		});
		try {
			for (const [key, meta] of [
				["aa1", { worktreePath: cwd, worktreeBranch: "initial" }],
				["aa2", { inheritedWorktreePath: cwd, parentAgentId: "aa1" }],
			] as const) {
				const file = writeClaudeSub(folder, key, {
					...meta,
					model: "opus",
					pickedEffortModel: "other",
				});
				appendFileSync(
					file,
					rec({
						type: "assistant",
						agentId: key,
						message: { role: "assistant", model: "claude-opus-example" },
					}) +
						rec({
							type: "user",
							agentId: key,
							message: { content: [{ model: "nested-model" }] },
						}),
				);
			}
			await local.subagents.refresh(parent.id);
			for (const key of ["aa1", "aa2"]) {
				const child = local.subagents.agentFor(`${parent.id}/sub:${key}`)!;
				expect(child).toMatchObject({
					cwd,
					branch: "task/current",
					model: "claude-opus-example",
				});
				expect((await local.subagents.transcript(child))?.cwd).toBe(cwd);
			}
		} finally {
			local.stop();
			scratch.close();
		}
	});

	test("not in /agents, selectors, `*`, broadcasts or counts", async () => {
		await service.subagents.refresh(lead.id);
		expect(service.subagents.counts(lead.id)).toEqual({
			total: 2,
			running: 1,
			done: 1,
		});
		const page = await getJson<AgentsPage>("/api/v1/agents");
		expect(page.body.items.map((a) => a.id)).toEqual([lead.id]);
		expect(page.body.total).toBe(1);
		expect(
			service.registry
				.resolvePool("*", lead)
				.some((a) => a.id.includes("/sub:")),
		).toBe(false);
		expect(
			service.app.views.matching("harness=claude").map((r) => r.id),
		).toEqual([lead.id]);
		const tree = await getJson<{ items: TreeNode[] }>("/api/v1/tree");
		expect(tree.body.items[0]?.rollup?.agents).toBe(1);
		const hello = await getJson<{ agents: number; features: string[] }>(
			"/api/v1/hello",
		);
		expect(hello.body.agents).toBe(1);
		expect(hello.body.features).toContain("subagents");
		expect(
			(await rig.api(`/api/v1/agents/${enc(`${lead.id}/sub:a1`)}`)).status,
		).toBe(404);
		const sent = await postJson<{ receipts: Array<{ agentId: string }> }>(
			"/api/v1/send",
			{ to: "select:*", body: "hello all" },
		);
		expect(sent.body.receipts.map((r) => r.agentId)).toEqual([lead.id]);
	});

	test("the agent row carries counts once found", async () => {
		const row = await getJson<AgentRow>(`/api/v1/agents/${enc(lead.id)}`);
		expect(row.body.subagents).toEqual({ total: 2, running: 1, done: 1 });
	});
});

describe("listing", () => {
	test("GET /agents/:id/subagents lists newest first, with messaging", async () => {
		const { status, body: list } = await getJson<SubagentList>(
			`/api/v1/agents/${enc(lead.id)}/subagents`,
		);
		expect(status).toBe(200);
		expect(list).toMatchObject({ agentId: lead.id, total: 2, running: 1 });
		const a1 = list.items.find((i) => i.id === `${lead.id}/sub:a1`)!;
		expect(a1).toMatchObject({
			parentId: lead.id,
			name: "Map the code",
			harness: "claude",
			kind: "task",
			state: "done",
			callId: "toolu_a1",
			hasTranscript: true,
			color: null,
		});
		expect(a1.messaging.mode).toBe("parent");
		expect(a1.messaging.note).toContain(
			"Map the code cannot receive a direct message now",
		);
		expect(a1.messaging.note).toContain("lead");
	});

	test("GET /subagents/:id; unknown ids are 404", async () => {
		const one = await getJson<SubagentRow>(
			`/api/v1/subagents/${enc(`${lead.id}/sub:a2`)}`,
		);
		expect(one.body.name).toBe("Write tests");
		expect(
			(await rig.api(`/api/v1/subagents/${enc(`${lead.id}/sub:nope`)}`)).status,
		).toBe(404);
		expect(
			(await rig.api("/api/v1/agents/claude%3Anobody/subagents")).status,
		).toBe(404);
	});

	test("the sweep lists again only when the folder moved", async () => {
		const list = driverFor("claude")!.subagents!;
		const real = list.list;
		let calls = 0;
		list.list = (a) => {
			calls++;
			return real(a);
		};
		try {
			writeClaudeSub(sessionDir, "a2", {
				agentType: "general-purpose",
				description: "Write tests",
				toolUseId: "toolu_a2",
				finished: true,
			});
			await service.subagents.refresh(lead.id);
			await service.subagents.sweep();
			calls = 0;
			await service.subagents.sweep();
			expect(calls).toBe(0);
			writeClaudeSub(sessionDir, "a3", {
				agentType: "Plan",
				description: "Plan the work",
				toolUseId: "toolu_a3",
			});
			const t = (Date.now() + 3000) / 1000;
			utimesSync(join(sessionDir, "subagents"), t, t);
			await service.subagents.sweep();
			expect(calls).toBe(1);
			expect(service.subagents.counts(lead.id)).toEqual({
				total: 3,
				running: 1,
				done: 2,
			});
		} finally {
			list.list = real;
		}
	});
});

test("unvisited API parents publish counts on the first sweep and discover children after an empty list", async () => {
	const isolatedStore = new Store(":memory:");
	const svc = new PulsarService({ store: isolatedStore, scan: false });
	const parent = svc.registry.upsert(
		agentRecord({
			id: "codex:unvisited",
			harness: "codex",
			sessionId: "unvisited",
			status: "idle",
		}),
	);
	const driver = driverFor("codex")!.subagents!;
	const saved = driver.list;
	let now = Date.now();
	svc.subagents.now = () => now;
	const child: FoundSubagent = {
		key: "one",
		name: "one",
		kind: "session",
		agentType: null,
		description: null,
		state: "idle",
		startedAt: now,
		updatedAt: now,
		finishedAt: null,
		callId: null,
		parentKey: null,
		sessionId: "one",
		file: null,
	};
	let rows = [child];
	let calls = 0;
	driver.list = async () => {
		calls++;
		return rows;
	};
	const totals: number[] = [];
	svc.events.on("subagents", (event) => {
		if (event.agentId === parent.id) totals.push(event.counts?.total ?? 0);
	});
	try {
		await svc.subagents.sweep();
		expect(svc.subagents.counts(parent.id)?.total).toBe(1);
		await svc.subagents.sweep();
		expect(calls).toBe(1);
		rows = [];
		now += 30_000;
		await svc.subagents.sweep();
		expect(svc.subagents.counts(parent.id)).toBeUndefined();
		rows = [child];
		now += 30_000;
		await svc.subagents.sweep();
		expect(calls).toBe(2);
		now += 600_000;
		await svc.subagents.sweep();
		expect(totals).toEqual([1, 0, 1]);
	} finally {
		driver.list = saved;
		svc.stop();
		isolatedStore.close();
	}
});

describe("dead subagents", () => {
	const SESSION2 = "0000dddd-1111-4222-8333-444455556666";
	let lead2: Agent;
	let dir2: string;

	beforeAll(() => {
		lead2 = rig.seedAgent({
			harness: "claude",
			sessionId: SESSION2,
			cwd: CWD,
			project: "subs",
			name: "lead2",
			status: "busy",
		});
		dir2 = claudeSessionDir(CWD, SESSION2)!;
		const now = Date.now();
		writeClaudeTeam(join(dir, "claude"), "team2", SESSION2, [
			{ name: "mate", joinedAt: now - 60 * 60_000 },
		]);
		writeClaudeSub(
			dir2,
			"m1",
			{
				agentType: "general-purpose",
				name: "mate",
				description: "Wait for work",
				taskKind: "in_process_teammate",
				teamName: "team2",
				color: "orange",
			},
			{
				mtime: now - 5 * 60_000,
				started: new Date(now - 50 * 60_000).toISOString(),
			},
		);
		writeClaudeSub(
			dir2,
			"old1",
			{
				agentType: "Explore",
				description: "Long ago",
				toolUseId: "toolu_old",
				finished: true,
			},
			{
				mtime: now - DONE_KEEP_MS - 24 * 60 * 60_000,
				started: new Date(now - DONE_KEEP_MS - 25 * 3600_000).toISOString(),
			},
		);
		writeClaudeSub(
			dir2,
			"new1",
			{
				agentType: "Explore",
				description: "Recent",
				toolUseId: "toolu_new",
				finished: true,
			},
			{
				mtime: now - 60 * 60_000,
				started: new Date(now - 70 * 60_000).toISOString(),
			},
		);
	});

	test("finished more than a day ago: left out of lists and counts, still opens", async () => {
		await service.subagents.refresh(lead2.id);
		expect(service.subagents.counts(lead2.id)).toEqual({
			total: 2,
			running: 0,
			done: 1,
		});
		const list = await getJson<SubagentList>(
			`/api/v1/agents/${enc(lead2.id)}/subagents`,
		);
		expect(list.body.items.map((i) => i.id.split("/sub:")[1]).sort()).toEqual([
			"m1",
			"new1",
		]);
		expect(list.body.items.find((i) => i.id.endsWith("/sub:m1"))?.color).toBe(
			"orange",
		);
		const old = await getJson<SubagentRow>(
			`/api/v1/subagents/${enc(`${lead2.id}/sub:old1`)}`,
		);
		expect(old.body).toMatchObject({ name: "Long ago", state: "done" });
		expect(service.subagents.agentFor(`${lead2.id}/sub:old1`)).toBeTruthy();
	});

	test("a teammate shut down while idle turns done on the next sweep", async () => {
		await service.subagents.refresh(lead2.id);
		expect(
			service.subagents.cached(lead2.id).find((r) => r.id.endsWith(":m1"))
				?.state,
		).toBe("idle");
		writeClaudeTeam(join(dir, "claude"), "team2", SESSION2, [], {
			mtime: Date.now() + 5000,
		});
		const real = service.subagents.now;
		service.subagents.now = () => Date.now() + 60_000;
		try {
			await service.subagents.sweep();
		} finally {
			service.subagents.now = real;
		}
		expect(service.subagents.counts(lead2.id)).toEqual({
			total: 2,
			running: 0,
			done: 2,
		});
	});

	test("a gone parent's subagents are all done on the next sweep", async () => {
		writeClaudeTeam(
			join(dir, "claude"),
			"team2",
			SESSION2,
			[{ name: "mate", joinedAt: Date.now() - 60 * 60_000 }],
			{ mtime: Date.now() + 10_000 },
		);
		await service.subagents.refresh(lead2.id);
		expect(service.subagents.counts(lead2.id)?.done).toBe(1);
		service.registry.get(lead2.id)!.status = "gone";
		try {
			await service.subagents.sweep();
			expect(service.subagents.counts(lead2.id)).toEqual({
				total: 2,
				running: 0,
				done: 2,
			});
			await service.subagents.refresh(lead2.id);
			expect(service.subagents.counts(lead2.id)?.done).toBe(2);
		} finally {
			service.registry.get(lead2.id)!.status = "busy";
		}
	});
});

describe("the per-parent cap", () => {
	test("keeps a live subagent even under 200 newer finished ones", async () => {
		const SESSION3 = "0000eeee-1111-4222-8333-444455556666";
		const lead3 = rig.seedAgent({
			harness: "claude",
			sessionId: SESSION3,
			cwd: CWD,
			project: "subs",
			name: "lead3",
			status: "busy",
		});
		const dir3 = claudeSessionDir(CWD, SESSION3)!;
		const now = Date.now();
		writeClaudeSub(
			dir3,
			"live",
			{ agentType: "general-purpose", description: "Still going" },
			{ mtime: now, started: new Date(now - 3600_000).toISOString() },
		);
		for (let i = 0; i < 200; i++)
			writeClaudeSub(
				dir3,
				`f${i}`,
				{ agentType: "Explore", description: `F${i}`, finished: true },
				{ mtime: now - 60_000, started: new Date(now - 60_000).toISOString() },
			);
		await service.subagents.refresh(lead3.id);
		expect(service.subagents.counts(lead3.id)).toEqual({
			total: 200,
			running: 1,
			done: 199,
		});
	});
});

describe("transcripts", () => {
	test("a subagent's own log, without the sidechain mark", async () => {
		const { status, body } = await getJson<{
			events: TranscriptEvent[];
			available: boolean;
		}>(`/api/v1/agents/${enc(`${lead.id}/sub:a1`)}/transcript`);
		expect(status).toBe(200);
		expect(body.available).toBe(true);
		expect(body.events.map((e) => e.text)).toContain("done by a1");
		expect(body.events.some((e) => e.sidechain)).toBe(false);
	});

	test("a fresh daemon finds a subagent it has not listed yet", async () => {
		const store2 = new Store(join(dir, "pulsar2.db"));
		const svc2 = new PulsarService({
			store: store2,
			scan: false,
			machine: "studio",
		});
		try {
			const lead2 = svc2.registry.upsert({
				harness: "claude",
				sessionId: SESSION,
				pid: null,
				cwd: CWD,
				project: "subs",
				branch: "main",
				tags: [],
				meta: {},
				registered: false,
			});
			const page = await svc2.transcripts.page(`${lead2.id}/sub:a1`);
			expect(page.available).toBe(true);
			expect(page.events.map((e) => e.text)).toContain("done by a1");
			await expect(svc2.transcripts.page(`${lead2.id}/sub:zz`)).rejects.toThrow(
				/no agent/,
			);
		} finally {
			svc2.stop();
			store2.close();
		}
	});
});

describe("live over SSE", () => {
	test("a `subagents` topic sends the list, then what changed", async () => {
		const sse = await openSse(rig.base);
		try {
			await sse.subscribe({ subagents: [lead.id] });
			await until(
				() =>
					sse.events.some(
						(e) => e.event === "subagents" && e.data.full === true,
					),
				15_000,
			);
			const full = sse.events.find((e) => e.event === "subagents")!.data;
			expect(full.agentId).toBe(lead.id);
			expect((full.items as SubagentRow[]).length).toBe(3);
			writeClaudeSub(sessionDir, "a4", {
				agentType: "Explore",
				description: "One more",
				toolUseId: "toolu_a4",
			});
			await service.subagents.refresh(lead.id);
			await until(
				() =>
					sse.events.some(
						(e) =>
							e.event === "subagents" &&
							e.data.full === false &&
							(e.data.items as SubagentRow[]).some((i) =>
								i.id.endsWith("/sub:a4"),
							),
					),
				15_000,
			);
		} finally {
			await sse.close();
		}
	}, 30_000);
});

describe("messaging", () => {
	test("an expired hook route cannot queue a new message even with a fresh discovery cache", async () => {
		const key = "a4feed";
		writeClaudeSub(sessionDir, key, { name: "Expiring child" });
		const original = service.subagents.hookCanDeliver;
		let active = true;
		service.subagents.hookCanDeliver = (parent, candidate) =>
			parent.id === lead.id && candidate === key && active;
		try {
			await service.subagents.refresh(lead.id);
			const id = `${lead.id}/sub:${key}`;
			const stale = service.registry.find(id)!;
			expect(stale.reach).toBe("pull");
			active = false;
			expect(service.registry.list(`id=${id}`)).toEqual([]);
			const sent = await service.mailbox.send(
				service.registry.operator(),
				{
					to: `agent:${id}`,
					body: "expired proof test",
					priority: "normal",
					replyTo: null,
					expectReply: false,
				},
				[stale],
			);
			expect(sent.receipts).toMatchObject([{ agentId: id, state: "refused" }]);
			expect(store.unreadCount(id)).toBe(0);
		} finally {
			service.subagents.hookCanDeliver = original;
			await service.subagents.refresh(lead.id);
		}
	});

	test("a Claude subagent can't take a message: refused with where it would go", async () => {
		const { status, body } = await postJson<{
			error: { code: string; message: string };
			parentId: string;
		}>("/api/v1/send", { ids: [`${lead.id}/sub:a1`], body: "status?" });
		expect(status).toBe(409);
		expect(body.error.code).toBe("subagent_unreachable");
		expect(body.error.message).toContain("Send via parent delivers it to lead");
		expect(body.parentId).toBe(lead.id);
	});

	test("viaParent sends it to the parent, naming the subagent", async () => {
		const { status, body: sent } = await postJson<{
			message: { body: string };
			receipts: Array<{ agentId: string }>;
		}>("/api/v1/send", {
			ids: [`${lead.id}/sub:a1`],
			body: "status?",
			viaParent: true,
		});
		expect(status).toBe(200);
		expect(sent.receipts.map((r) => r.agentId)).toEqual([lead.id]);
		expect(sent.message.body).toBe(
			'For your subagent "Map the code" (a1): status?',
		);
	});

	test("a harness with a verified way in delivers to the subagent's own session", async () => {
		const oc = driverFor("opencode") as HarnessDriver;
		const sub = oc.subagents!;
		const realList = sub.list;
		const realDeliver = oc.push!.deliver;
		const realCanPush = oc.push!.canPush;
		const realNow = service.subagents.now;
		const delivered: Array<{ sessionId: string | null; text: string }> = [];
		const kid: FoundSubagent = {
			key: "ses_kid",
			name: "explore",
			kind: "session",
			agentType: "explore",
			description: null,
			state: "running",
			startedAt: 1,
			updatedAt: 2,
			finishedAt: null,
			callId: null,
			parentKey: null,
			sessionId: "ses_kid",
			file: null,
		};
		sub.list = async () => [kid];
		oc.push!.deliver = async (agent, text) => {
			delivered.push({ sessionId: agent.sessionId, text });
			return { ok: true, via: "opencode-api" };
		};
		const closed = new AbortController();
		try {
			const parent = rig.seedAgent({
				harness: "opencode",
				sessionId: "ses_parent",
				cwd: "/work/oc",
				project: "oc",
				name: "oc-lead",
				status: "busy",
			});
			const id = `${parent.id}/sub:ses_kid`;
			const standalone = rig.seedAgent({
				...parent,
				sessionId: "ses_kid",
				name: "explore",
			});
			const sender = service.registry.operator();
			const send = (to: string) =>
				service.mailbox.send(sender, {
					to: to.includes("=") ? `select:${to}` : `agent:${to}`,
					body: "native fixture",
					priority: "normal",
					replyTo: null,
					expectReply: false,
				});
			expect((await send(id)).receipts).toMatchObject([
				{ agentId: id, state: "sent" },
			]);
			expect(service.registry.list("name=explore").map((a) => a.id)).toEqual([
				id,
			]);
			expect(service.registry.live().map((a) => a.id)).not.toContain(
				standalone.id,
			);
			expect((await send("name=explore project=oc")).receipts).toMatchObject([
				{ agentId: id, state: "sent" },
			]);
			expect(
				(await send(`id=${standalone.id} project=oc`)).receipts,
			).toMatchObject([{ agentId: id, state: "sent" }]);
			expect(
				(await getJson<SubagentRow>(`/api/v1/subagents/${enc(id)}`)).body
					.messaging.mode,
			).toBe("direct");
			const sent = await postJson<{
				receipts: Array<{ agentId: string; state: string; via: string }>;
			}>("/api/v1/send", { ids: [id, standalone.id], body: "look at src/" });
			expect(sent.status).toBe(200);
			expect(sent.body.receipts[0]?.agentId).toBe(id);
			expect(sent.body.receipts).toHaveLength(1);
			await until(() => delivered.length === 4, 15_000);
			expect(delivered.every((push) => push.sessionId === "ses_kid")).toBe(
				true,
			);
			expect(delivered[3]?.text).toContain("look at src/");
			expect(service.registry.get(id)).toBeUndefined();

			const bound = service.subagents.agentFor(id)!;
			bound.registered = true;
			bound.meta.subagentNative = "1";
			service.registry.registerSubagent(bound);
			const childCaller: Caller = {
				principal: { kind: "agent", agentId: id },
				closed: closed.signal,
				emit() {},
			};
			service.attach(childCaller);
			service.setRole(childCaller, "mcp");
			oc.push!.canPush = () => false;
			await service.subagents.refresh(parent.id);
			expect((await service.subagents.get(id)).messaging.note).toContain(
				"own inbox or wait",
			);
			expect(service.registry.find(id)?.reach).toBe("pull");
			const queued = await send(id);
			expect(queued.receipts).toMatchObject([
				{
					agentId: id,
					state: "queued",
					detail: expect.stringContaining("own inbox"),
				},
			]);
			expect(
				await service.handle(childCaller, "inbox", { markRead: false }),
			).toMatchObject(
				expect.arrayContaining([
					expect.objectContaining({ id: queued.message.id }),
				]),
			);
			expect(delivered).toHaveLength(4);
			closed.abort();
			await service.subagents.refresh(parent.id);
			await expect(send(id)).rejects.toMatchObject({ code: "no_recipients" });
			oc.push!.canPush = realCanPush;
			await service.subagents.refresh(parent.id);
			const stale = service.registry.find(id)!;
			expect(
				service.registry.resolvePool("*", sender).map((target) => target.id),
			).not.toContain(id);

			sub.list = async () => [{ ...kid, state: "done" }];
			service.subagents.now = () => realNow() + 3_000;
			const expired = await service.mailbox.send(
				sender,
				{
					to: `agent:${id}`,
					body: "stale address",
					priority: "normal",
					replyTo: null,
					expectReply: false,
				},
				[stale],
			);
			expect(expired.receipts).toMatchObject([
				{ agentId: id, state: "refused" },
			]);
			expect(delivered).toHaveLength(4);
			expect(
				(await postJson("/api/v1/send", { ids: [id], body: "again" })).status,
			).toBe(409);
			expect(
				(await getJson<SubagentRow>(`/api/v1/subagents/${enc(id)}`)).body
					.messaging.mode,
			).toBe("parent");
			expect(
				(
					await postJson("/api/v1/send", {
						ids: [id],
						viaParent: true,
						body: "again",
					})
				).status,
			).toBe(200);
		} finally {
			closed.abort();
			sub.list = realList;
			oc.push!.deliver = realDeliver;
			oc.push!.canPush = realCanPush;
			service.subagents.now = realNow;
		}
	});
});
