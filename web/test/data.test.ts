// Must come first: TanStack decides "server or browser" when it loads.
import "./window-shim.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { focusManager, hashKey, QueryClient } from "@tanstack/react-query";
import {
	failureKind,
	openEvents,
	ProveCancelled,
	retryAfterMs,
} from "../src/api/client.ts";
import type {
	AgentRow,
	AgentsPage,
	Approval,
	AttentionList,
	DecideResponse,
	SendRequest,
	SendResult,
	ServerEvent,
	StopResult,
	Subscription,
	TranscriptEvent,
	TreeNode,
} from "../src/api/types.ts";
import { keys } from "../src/data/keys.ts";
import { LiveSync, type Transport } from "../src/data/live.ts";
import {
	decideConfirmed,
	localId,
	QUEUE_WAIT_MS,
	sendWithRollback,
	stopConfirmed,
} from "../src/data/mutations.ts";
import { observeLive } from "../src/data/observe.ts";
import {
	applyListUpdate,
	applyTranscriptLive,
	applyTranscriptPage,
	type ListData,
	LOCAL_TTL_MS,
	reconcileLocal,
	type TranscriptData,
	transcriptPending,
} from "../src/data/patch.ts";
import { isStopping, localSend } from "../src/data/pending.ts";
import { createPrefetcher } from "../src/data/prefetch.ts";
import { defs, fetchMoreTree, transcriptDef } from "../src/data/queries.ts";
import { deriveSubscription } from "../src/data/topics.ts";
import {
	makeTranscriptEvent as ev,
	makeTreeLeaf as leaf,
	makeAgentRow as row,
} from "./helpers.tsx";

const withFetch = async <T>(
	fn: (...args: never[]) => Promise<Response>,
	run: () => Promise<T>,
): Promise<T> => {
	const real = globalThis.fetch;
	globalThis.fetch = fn as typeof fetch;
	try {
		return await run();
	} finally {
		globalThis.fetch = real;
	}
};

function fakeTransport() {
	let handlers: Parameters<Transport>[0] | null = null;
	let opens = 0;
	const transport: Transport = (h) => {
		handlers = h;
		opens++;
		return { close: () => h.onState("closed") };
	};
	return {
		transport,
		get opens() {
			return opens;
		},
		emit: (e: ServerEvent) => handlers?.onEvent(e),
		state: (s: "open" | "retrying" | "closed") => handlers?.onState(s),
	};
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 10_000, what = "it") {
	const end = performance.now() + timeoutMs;
	while (!cond()) {
		if (performance.now() > end)
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await tick(5);
	}
}

interface Rig {
	client: QueryClient;
	live: LiveSync;
	t: ReturnType<typeof fakeTransport>;
	subs: Subscription[];
}
const rigs: Rig[] = [];

function rig(
	applySubscription: (sub: Subscription) => Promise<boolean> = async () => true,
): Rig {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 0 } },
	});
	client.mount();
	const t = fakeTransport();
	const subs: Subscription[] = [];
	const live = new LiveSync({
		client,
		transport: t.transport,
		subscribe: async (_id, sub) => {
			subs.push(sub);
			return applySubscription(sub);
		},
		debounceMs: 0,
		frame: (fn) => fn(),
	});
	const r = { client, live, t, subs };
	rigs.push(r);
	return r;
}

async function connect(r: Rig) {
	r.live.start();
	r.t.state("open");
	r.t.emit({
		type: "ready",
		data: { streamId: "s1", bootId: "b", resumed: false },
	});
	await tick(5);
}

afterEach(() => {
	for (const r of rigs.splice(0)) {
		r.live.dispose();
		r.client.unmount();
		r.client.clear();
	}
	focusManager.setFocused(undefined);
});

const txData = (
	events: TranscriptEvent[],
	over: Partial<TranscriptData> = {},
): TranscriptData => ({ events, cursor: null, available: true, ...over });
const list = (
	items: TreeNode[],
	nextCursor: string | null = null,
): ListData<TreeNode> => ({ items, nextCursor, total: items.length });

test("retired stream ack, session subscription ordering, and first history race with live frame", async () => {
	let accepted = false;
	const r1 = rig(async () => accepted);
	await connect(r1);
	const count = r1.subs.length;
	await r1.live.flush();
	expect(r1.subs).toHaveLength(count + 1);
	accepted = true;
	await r1.live.flush();
	await r1.live.flush();
	expect(r1.subs).toHaveLength(count + 2);

	const first = Promise.withResolvers<void>();
	let applied: Subscription | undefined;
	const r2 = rig(async (sub) => {
		if (!sub.session) await first.promise;
		applied = sub;
		return true;
	});
	await connect(r2);
	const observer = observeLive(r2.client, r2.live, {
		queryKey: keys.transcript("a"),
		queryFn: async () => txData([]),
		poll: false,
	});
	try {
		const settled = r2.live.flush();
		expect(r2.subs.map((s) => s.session)).toEqual([null]);
		first.resolve();
		await settled;
		expect(applied?.session).toBe("a");
	} finally {
		first.resolve();
		observer.stop();
	}

	const { client, live } = rig();
	const history = Promise.withResolvers<Response>();
	await withFetch(
		() => history.promise,
		async () => {
			const def = transcriptDef(
				client,
				"a",
				async () => {},
				(agent, fn) =>
					live.on("transcript", (b) => b.agentId === agent && fn(b.events)),
			);
			const req = def.queryFn({ signal: new AbortController().signal });
			live.onEvent({
				type: "transcript",
				data: { agent: "a", events: [ev("live", 2)] },
			});
			expect(client.getQueryData(keys.transcript("a"))).toBeUndefined();
			history.resolve(
				Response.json({
					events: [ev("history", 1)],
					cursor: "123",
					available: true,
				}),
			);
			const merged = await req;
			expect(merged.events.map((e) => e.id)).toEqual(["history", "live"]);
			expect(merged.cursor).toBe("123");
		},
	);
});

describe("stream events patch the right keys", () => {
	test("tree & agent row patch across views, keeping untouched row identity and full order", () => {
		const { client, live } = rig();
		const k = keys.tree("machines", "", "needs"),
			other = keys.tree("projects", "", "needs");
		client.setQueryData(k, list([leaf("a"), leaf("b")]));
		client.setQueryData(other, list([leaf("a")]));
		live.onEvent({
			type: "tree",
			data: {
				group: "machines",
				filter: "",
				full: false,
				items: [leaf("b", { state: "busy" }), leaf("new")],
				removed: ["n:a"],
				order: ["n:new", "n:b"],
				total: 2,
			},
		});
		const d = client.getQueryData<ListData<TreeNode>>(k)!;
		expect(d.items.map((n) => n.id)).toEqual(["n:new", "n:b"]);
		expect(d.items[1]!.agent!.state).toBe("busy");
		expect(
			client.getQueryData<ListData<TreeNode>>(other)!.items.map((n) => n.id),
		).toEqual(["n:a"]);

		const a = row("a"),
			b = row("b");
		client.setQueryData(keys.agent("a"), a);
		client.setQueryData(keys.recent(), { items: [a, b] });
		client.setQueryData(keys.children("m1", "", "needs"), list([leaf("a")]));
		const page: AgentsPage = {
			items: [a],
			total: 1,
			nextCursor: null,
			machines: 1,
			totals: { wakes: 1 } as AgentsPage["totals"],
		};
		client.setQueryData(keys.agents("*", "attention", 50), {
			pages: [page],
			pageParams: [null],
		});
		live.onEvent({
			type: "agent",
			data: { id: "a", agent: row("a", { state: "busy" }), full: false },
		});
		expect(client.getQueryData<AgentRow>(keys.agent("a"))!.state).toBe("busy");
		const recent = client.getQueryData<{ items: AgentRow[] }>(keys.recent())!;
		expect(recent.items[0]!.state).toBe("busy");
		expect(recent.items[1]).toBe(b);
		expect(
			client.getQueryData<ListData<TreeNode>>(keys.children("m1", "", "needs"))!
				.items[0]!.agent!.state,
		).toBe("busy");
		expect(
			client.getQueryData<{ pages: AgentsPage[] }>(
				keys.agents("*", "attention", 50),
			)!.pages[0]!.items[0]!.state,
		).toBe("busy");

		const next = applyListUpdate(list([leaf("a"), leaf("b"), leaf("c")]), {
			full: true,
			items: [leaf("c"), leaf("a"), leaf("d")],
			total: 3,
		});
		expect(next.items.map((n) => n.id)).toEqual(["n:a", "n:d", "n:c"]);
	});

	test("stale HTTP fetches cannot overwrite newer attention, approval, receipts, or queue events", async () => {
		const { client, live } = rig();
		const empty = { items: [], total: 0 };
		client.setQueryData(keys.attention(), empty);
		const pAtt = Promise.withResolvers<AttentionList>();
		const fAtt = client.fetchQuery({
			queryKey: keys.attention(),
			queryFn: () => pAtt.promise,
			staleTime: 0,
		});
		const input = {
			id: "new-input",
			kind: "approval" as const,
			agent: row("omp"),
			title: "Commit",
			createdAt: 2,
		};
		live.onEvent({
			type: "attention",
			data: { items: [input], total: 1, full: false },
		});
		pAtt.resolve(empty);
		await fAtt.catch(() => {});
		expect(client.getQueryData<AttentionList>(keys.attention())?.items).toEqual(
			[input],
		);

		const ap = { requestId: "r1", agentId: "a", state: "pending" } as Approval;
		const pAp = Promise.withResolvers<Approval>();
		const fAp = client.fetchQuery({
			queryKey: keys.approval("r1"),
			queryFn: () => pAp.promise,
		});
		const resolved: Approval = { ...ap, state: "allowed" };
		live.onEvent({ type: "approval", data: { approval: resolved } });
		pAp.resolve(ap);
		await fAp.catch(() => {});
		expect(client.getQueryData(keys.approval("r1"))).toEqual(resolved);

		const pMix = Promise.withResolvers<unknown>();
		const fRec = client.fetchQuery({
			queryKey: keys.receipts("m"),
			queryFn: () => pMix.promise,
		});
		const fQ = client.fetchQuery({
			queryKey: keys.queue("a"),
			queryFn: () => pMix.promise,
		});
		live.onEvent({ type: "queue", data: { agentId: "a", items: [] } });
		const receipt = {
			messageId: "m",
			totals: { done: 1 },
			full: false,
			message: { id: "m" } as never,
			items: [],
			total: 1,
			replies: [],
			nextCursor: null,
		};
		live.onEvent({ type: "receipts", data: receipt });
		pMix.resolve({ state: "queued" });
		await Promise.allSettled([fRec, fQ]);
		expect(client.getQueryData(keys.queue("a"))).toMatchObject({ items: [] });
		expect(client.getQueryData(keys.receipts("m"))).toEqual(receipt);
	});

	test("attention, count, receipts, results and approvals land on their keys", () => {
		const { client, live } = rig();
		const item = {
			id: "x",
			kind: "approval" as const,
			agent: row("a", { state: "needs-you" }),
			title: "Approval",
			createdAt: 1,
		};
		live.onEvent({
			type: "attention",
			data: { items: [item], total: 1, full: true },
		});
		expect(client.getQueryData<AttentionList>(keys.attention())!.items).toEqual(
			[item],
		);
		live.onEvent({
			type: "query",
			data: {
				selector: "project=x",
				total: 3,
				machines: 2,
				totals: {} as never,
				full: true,
			},
		});
		expect(
			client.getQueryData<{ total: number }>(keys.count("project=x"))!.total,
		).toBe(3);
		live.onEvent({
			type: "receipts",
			data: {
				messageId: "m",
				full: true,
				message: { id: "m" } as never,
				totals: { delivered: 1 },
				items: [],
				total: 1,
				replies: [],
				nextCursor: null,
			},
		});
		expect(
			client.getQueryData<{ totals: object }>(keys.receipts("m"))!.totals,
		).toEqual({ delivered: 1 });
		client.setQueryData(keys.agents("*", "attention", 2), {
			pages: [
				{
					items: [row("a")],
					total: 1,
					machines: 1,
					nextCursor: null,
					totals: {},
				},
			],
			pageParams: [null],
		});
		live.onEvent({
			type: "results",
			data: {
				selector: "*",
				sort: "attention",
				offset: 0,
				limit: 2,
				items: [row("z"), row("a")],
				total: 2,
				machines: 1,
				full: false,
			},
		});
		expect(
			client
				.getQueryData<{ pages: AgentsPage[] }>(
					keys.agents("*", "attention", 2),
				)!
				.pages[0]!.items.map((a) => a.id),
		).toEqual(["z", "a"]);
		const ap = { requestId: "r1", agentId: "a", state: "pending" } as Approval;
		live.onEvent({ type: "approval", data: { approval: ap } });
		live.onEvent({
			type: "approval",
			data: { approval: { ...ap, state: "allowed" } },
		});
		expect(client.getQueryData<Approval>(keys.approval("r1"))!.state).toBe(
			"allowed",
		);
		expect(
			client
				.getQueryData<{ approval: Approval }[]>(keys.approvals())!
				.map((s) => s.approval.state),
		).toEqual(["allowed"]);
	});

	test("transcript merges, page conflicts, miss/unsupported/live recovery, and 250k large gap refresh", () => {
		const { client, live } = rig();
		const k = keys.transcript("a");
		client.setQueryData(
			k,
			txData([ev("1", 1), ev("2", 2, { text: "par" })], { cursor: "c" }),
		);
		const seen: TranscriptEvent[][] = [];
		live.on("transcript", (v) => seen.push(v.events));
		live.onEvent({
			type: "transcript",
			data: {
				agent: "a",
				events: [ev("2", 2, { text: "partial" }), ev("3", 3)],
			},
		});
		const merged = client.getQueryData<TranscriptData>(k)!;
		expect(merged.events.map((e) => [e.id, e.text])).toEqual([
			["1", "1"],
			["2", "partial"],
			["3", "3"],
		]);
		expect(merged.cursor).toBe("c");
		expect(seen).toHaveLength(1);

		const held = txData(
			[ev("x", 1, { text: "par" }), ev("y", 2, { text: "live, newer" })],
			{ cursor: "c" },
		);
		const pg = txData(
			[ev("x", 1, { text: "partial done" }), ev("y", 2, { text: "page" })],
			{ cursor: "c2" },
		);
		expect(
			applyTranscriptPage(held, pg, false, new Set(["y"])).events.map(
				(e) => e.text,
			),
		).toEqual(["partial done", "live, newer"]);
		expect(
			applyTranscriptPage(held, pg, true, new Set()).events.map((e) => e.text),
		).toEqual(["par", "live, newer"]);

		const miss = (missing?: "unsupported" | "no_session" | "not_found") => ({
			events: [],
			cursor: null,
			available: false,
			...(missing ? { missing } : {}),
		});
		expect(applyTranscriptPage(held, miss(), false, new Set()).available).toBe(
			true,
		);
		const bare = applyTranscriptPage(undefined, miss(), false);
		expect([bare.available, bare.missing, transcriptPending(bare)]).toEqual([
			false,
			"not_found",
			true,
		]);
		const noSess = applyTranscriptPage(undefined, miss("no_session"), false);
		expect([noSess.missing, transcriptPending(noSess)]).toEqual([
			"no_session",
			true,
		]);
		const unsup = applyTranscriptPage(undefined, miss("unsupported"), false);
		expect([unsup.missing, transcriptPending(unsup)]).toEqual([
			"unsupported",
			false,
		]);
		const found = applyTranscriptPage(
			bare,
			txData([ev("a", 1)]),
			false,
			new Set(),
		);
		expect([found.available, found.missing, transcriptPending(found)]).toEqual([
			true,
			undefined,
			false,
		]);
		expect(transcriptPending(undefined)).toBe(false);

		const liveAfterMiss = applyTranscriptLive(bare, [ev("a", 1)]);
		expect([
			liveAfterMiss.available,
			liveAfterMiss.missing,
			liveAfterMiss.events.map((e) => e.id),
		]).toEqual([true, undefined, ["a"]]);
		expect(transcriptPending(liveAfterMiss)).toBe(true);
		const history = txData([ev("a", 1)], { cursor: "older" });
		for (const h of [miss(), liveAfterMiss]) {
			const f = applyTranscriptPage(h, history, false, new Set());
			expect([f.cursor, transcriptPending(f)]).toEqual(["older", false]);
			expect(applyTranscriptPage(f, miss(), true).cursor).toBe("older");
		}

		const huge = txData(
			Array.from({ length: 250_000 }, (_, i) => ev(String(i), i)),
		);
		const latest = ev("latest", 250_000);
		const refreshed = applyTranscriptPage(
			huge,
			txData([latest], { cursor: "older" }),
			false,
		);
		expect(refreshed.events).toEqual([latest]);
		expect(refreshed.cursor).toBe("older");
	});

	test("tree refresh keeps loaded window in server order, then pages from new cursor", async () => {
		const client = new QueryClient();
		const remote = Array.from({ length: 700 }, (_, i) => leaf(String(699 - i)));
		const requests: number[] = [];
		try {
			await withFetch(
				async (input: string) => {
					const u = new URL(input, "https://app.test");
					const offset = Number(u.searchParams.get("cursor")?.slice(1) ?? 0);
					const limit = Number(u.searchParams.get("limit") ?? 100);
					requests.push(limit);
					const items = remote.slice(offset, offset + limit);
					const next = offset + items.length;
					return Response.json({
						items,
						total: remote.length,
						nextCursor: next < remote.length ? `p${next}` : null,
					});
				},
				async () => {
					for (const def of [
						defs.tree(client, "machines", "", "name"),
						defs.children(client, "m:1", "", "name"),
					]) {
						const key = def.queryKey;
						client.setQueryData(key, {
							items: Array.from({ length: 620 }, (_, i) => leaf(`old${i}`)),
							nextCursor: "p620",
							total: 700,
						});
						const fresh = await def.queryFn({
							signal: new AbortController().signal,
						});
						expect(fresh.items).toEqual(remote.slice(0, 620));
						expect(fresh.nextCursor).toBe("p620");
						client.setQueryData(key, fresh);
						await fetchMoreTree(client, key);
						expect(client.getQueryData(key)).toEqual({
							items: remote,
							total: 700,
							nextCursor: null,
						});
					}
					expect(requests).toEqual([500, 120, 100, 500, 120, 100]);
				},
			);
		} finally {
			client.clear();
		}
	});
});

describe("subscription & live notices", () => {
	test("slots follow mounted queries; deriveSubscription & 20-agent git cap", async () => {
		const r = rig();
		await connect(r);
		const fn = async () => list([]);
		const stops = [
			observeLive(r.client, r.live, {
				queryKey: keys.tree("machines", "x", "needs"),
				queryFn: fn,
				poll: false,
			}),
			observeLive(r.client, r.live, {
				queryKey: keys.children("node1", "x", "needs"),
				queryFn: fn,
				poll: false,
			}),
			observeLive(r.client, r.live, {
				queryKey: keys.agent("a1"),
				queryFn: async () => row("a1"),
				poll: false,
			}),
		];
		await tick(5);
		expect(r.subs.at(-1)).toMatchObject({
			window: { group: "machines", filter: "x" },
			expanded: ["node1"],
			session: "a1",
		});
		for (const s of stops) s.stop();
		await tick(5);
		expect(r.subs.at(-1)).toEqual({
			expanded: [],
			window: null,
			session: null,
			query: null,
			results: null,
			receipts: [],
		});

		const d1 = deriveSubscription([
			{ key: keys.count("a"), seq: 1 },
			{ key: keys.count("b"), seq: 2 },
			{ key: keys.hello(), seq: 3 },
			{ key: keys.attention(), seq: 4 },
		]);
		expect(d1.sub.query).toBe("b");
		expect([
			d1.covered.has(hashKey(keys.count("b"))),
			d1.covered.has(hashKey(keys.count("a"))),
			d1.covered.has(hashKey(keys.hello())),
			d1.covered.has(hashKey(keys.attention())),
		]).toEqual([true, false, false, true]);

		const d2 = deriveSubscription([
			{ key: ["git", "status", "a"], seq: 1 },
			{ key: ["git", "status", "m2/b"], seq: 2 },
			{ key: ["git", "pr", "a"], seq: 3 },
			{ key: ["usage", "7d"], seq: 4 },
			{ key: ["agentUsage", "a"], seq: 5 },
		]);
		expect(d2.sub.git).toEqual(["a", "m2/b"]);
		expect([
			d2.covered.has(hashKey(["git", "status", "a"])),
			d2.covered.has(hashKey(["git", "status", "m2/b"])),
			d2.covered.has(hashKey(["git", "pr", "a"])),
			d2.covered.has(hashKey(["usage", "7d"])),
			d2.covered.has(hashKey(["agentUsage", "a"])),
			"git" in deriveSubscription([]).sub,
		]).toEqual([true, false, false, true, true, false]);

		const dCap = deriveSubscription(
			Array.from({ length: 25 }, (_, i) => ({
				key: ["git", "status", `a${i}`],
				seq: i,
			})),
		);
		expect(dCap.sub.git).toHaveLength(20);
		expect(dCap.sub.git).toContain("a24");
		expect(dCap.sub.git).not.toContain("a0");
		expect(dCap.covered.has(hashKey(["git", "status", "a0"]))).toBe(false);
	});

	test("usage, limit, git, and machines notices invalidate matching queries", () => {
		const { client, live } = rig();
		const stale = (k: unknown[]) => client.getQueryState(k)!.isInvalidated;
		for (const k of [
			["usage", "7d"],
			["usage", "24h"],
			["agentUsage", "a"],
			["git", "status", "a"],
			["git", "pr", "a"],
			["git", "review", "a"],
			["git", "review", "a", "file", "abc", "x.ts"],
			["issue", "a", "12"],
			["git", "status", "b"],
		])
			client.setQueryData(k, { v: 1 });
		live.onEvent({ type: "usage", data: { at: 1 } });
		expect([
			stale(["usage", "7d"]),
			stale(["usage", "24h"]),
			stale(["agentUsage", "a"]),
			stale(["git", "status", "a"]),
		]).toEqual([true, true, true, false]);
		client.setQueryData(["usage", "7d"], { v: 2 });
		client.setQueryData(["agentUsage", "a"], { v: 2 });
		live.onEvent({ type: "limit", data: { harness: "codex" } as never });
		expect([stale(["usage", "7d"]), stale(["agentUsage", "a"])]).toEqual([
			true,
			false,
		]);

		const seen: string[] = [];
		live.on("git", (e) => seen.push(e.agentId));
		live.onEvent({ type: "git", data: { agentId: "a" } });
		expect(
			[
				["git", "status", "a"],
				["git", "pr", "a"],
				["git", "review", "a"],
				["git", "review", "a", "file", "abc", "x.ts"],
				["issue", "a", "12"],
				["git", "status", "b"],
			].map(stale),
		).toEqual([true, true, true, false, true, false]);
		expect(seen).toEqual(["a"]);

		let machines = 0;
		live.on("machines", () => machines++);
		live.onEvent({ type: "machines", data: { at: 1 } });
		expect(machines).toBe(1);
	});
});

describe("fallbacks", () => {
	test("gap refetches active queries; transcript gap re-pages only that transcript", async () => {
		const r = rig();
		await connect(r);
		let recent = 0;
		const counts = { a: 0, b: 0 };
		const oRecent = observeLive(r.client, r.live, {
			queryKey: keys.recent(),
			queryFn: async () => {
				recent++;
				return { items: [] };
			},
			poll: false,
		});
		const mk = (id: "a" | "b") =>
			observeLive(r.client, r.live, {
				queryKey: keys.transcript(id),
				queryFn: async () => {
					counts[id]++;
					return txData([]);
				},
				poll: false,
			});
		const oa = mk("a"),
			ob = mk("b");
		await tick(5);
		expect(recent).toBe(1);
		r.t.emit({ type: "gap", data: { reason: "expired" } });
		await tick(5);
		expect(recent).toBe(2);
		expect(counts).toEqual({ a: 2, b: 2 });
		r.t.emit({
			type: "gap",
			data: { reason: "overflow", topic: "transcript", agent: "a" },
		});
		await tick(5);
		expect(counts).toEqual({ a: 3, b: 2 });
		oRecent.stop();
		oa.stop();
		ob.stop();
	});

	test("disconnect → polling starts without waiting; reconnect stops; hidden pauses; focus refetches", async () => {
		const r1 = rig();
		await connect(r1);
		let f1 = 0;
		const o1 = observeLive(r1.client, r1.live, {
			queryKey: keys.attention(),
			queryFn: async () => {
				f1++;
				return { items: [], total: 0 };
			},
			poll: 30,
		});
		await tick(10);
		expect(o1.interval()).toBe(false);
		const before = f1;
		await tick(100);
		expect(f1).toBe(before);
		r1.t.state("retrying");
		expect(o1.interval()).toBe(30);
		await until(() => f1 >= before + 2, 10_000, "two polls");
		r1.t.state("open");
		r1.t.emit({
			type: "ready",
			data: { streamId: "s2", bootId: "b", resumed: true },
		});
		await tick(5);
		expect(o1.interval()).toBe(false);
		o1.stop();

		const r2 = rig();
		let f2 = 0;
		const o2 = observeLive(r2.client, r2.live, {
			queryKey: keys.hello(),
			queryFn: async () => {
				f2++;
				return {} as never;
			},
			poll: 20,
		});
		await until(() => f2 >= 2, 10_000, "a poll");
		focusManager.setFocused(false);
		const paused = f2;
		await tick(100);
		expect([f2, o2.interval()]).toEqual([paused, 20]);
		focusManager.setFocused(true);
		await Promise.resolve();
		expect(f2).toBeGreaterThan(paused);
		o2.stop();
	}, 30_000);
});

describe("optimistic writes", () => {
	const seed = (client: QueryClient, over: Partial<TranscriptData> = {}) =>
		client.setQueryData(keys.transcript("a"), txData([ev("1", 1)], over));
	const events = (client: QueryClient) =>
		client.getQueryData<TranscriptData>(keys.transcript("a"))!.events;
	const ok = (messageId = "m1"): SendResult => ({
		messageId,
		total: 1,
		machines: 1,
		breakdown: [],
		counts: {},
	});
	const echo = (live: LiveSync, id: string, messageId?: string, text = "hi") =>
		live.onEvent({
			type: "transcript",
			data: {
				agent: "a",
				events: [
					ev(id, Date.now(), {
						role: "user",
						text,
						...(messageId ? { pulsar: { sender: "operator", messageId } } : {}),
					}),
				],
			},
		});
	const req = (clientId: string, body = "hi"): SendRequest => ({
		ids: ["a"],
		body,
		clientId,
	});

	test("send: sending -> sent, clientId vs dryRun, echoes before/after & identical repeat", async () => {
		const { client, live } = rig();
		seed(client);
		let during: string | null = null,
			shown = 0;
		await sendWithRollback(
			client,
			{ req: req("c_test0001"), agentId: "a" },
			async (r) => {
				shown = events(client).length;
				during = localSend(localId("c_test0001"))?.state ?? null;
				expect(r.clientId).toBe("c_test0001");
				return ok();
			},
		);
		expect([shown, during, localSend(localId("c_test0001"))?.state]).toEqual([
			2,
			"sending",
			"sent",
		]);
		expect(events(client)[1]!.pulsar?.messageId).toBe("m1");

		const seen: SendRequest[] = [];
		const cap = async (r: SendRequest) => {
			seen.push(r);
			return ok();
		};
		await sendWithRollback(client, { req: { to: "*", body: "x" } }, cap);
		await sendWithRollback(
			client,
			{ req: { to: "*", body: "x", dryRun: true } },
			cap,
		);
		expect(seen[0]!.clientId).toMatch(/^c_[a-z0-9]{8,}$/);
		expect(seen[1]!.clientId).toBeUndefined();

		seed(client);
		await sendWithRollback(
			client,
			{ req: req("c_test0002"), agentId: "a" },
			async () => ok("m2"),
		);
		echo(live, "other", "m-other");
		expect(events(client).map((e) => e.id)).toEqual([
			"1",
			localId("c_test0002"),
			"other",
		]);
		echo(live, "real", "m2");
		expect(events(client).map((e) => e.id)).toEqual(["1", "other", "real"]);

		seed(client);
		await sendWithRollback(
			client,
			{ req: req("c_test0003"), agentId: "a" },
			async () => {
				echo(live, "real3", "m3");
				return ok("m3");
			},
		);
		expect(events(client).map((e) => e.id)).toEqual(["1", "real3"]);

		seed(client);
		await sendWithRollback(
			client,
			{ req: req("c_test0020", "ok"), agentId: "a" },
			async () => ok("m20"),
		);
		echo(live, "real20", "m20", "ok");
		let mid: string[] = [];
		await sendWithRollback(
			client,
			{ req: req("c_test0021", "ok"), agentId: "a" },
			async () => {
				live.onEvent({
					type: "transcript",
					data: { agent: "a", events: [ev("x", Date.now())] },
				});
				mid = events(client).map((e) => e.id);
				return ok("m21");
			},
		);
		expect(mid).toEqual(["1", "real20", localId("c_test0021"), "x"]);
		echo(live, "real21", "m21", "ok");
		expect(events(client).map((e) => e.id)).toEqual([
			"1",
			"real20",
			"x",
			"real21",
		]);
	});

	test("send: failure/retry, discard, ProveCancelled/409, unavailable/viaParent, order, TTL", async () => {
		const { client, live } = rig();
		seed(client);
		const ids: (string | undefined)[] = [];
		let fail = true;
		await expect(
			sendWithRollback(
				client,
				{ req: req("c_test0004"), agentId: "a" },
				async (r) => {
					ids.push(r.clientId);
					if (fail) throw new Error("offline");
					return ok("m4");
				},
			),
		).rejects.toThrow("offline");
		const fid = localId("c_test0004");
		expect(localSend(fid)).toMatchObject({ state: "failed", error: "offline" });
		echo(live, "unrelated");
		expect(events(client).map((e) => e.id)).toContain(fid);
		fail = false;
		localSend(fid)!.retry();
		await tick();
		await tick();
		expect([ids, localSend(fid)?.state]).toEqual([
			["c_test0004", "c_test0004"],
			"sent",
		]);
		expect(events(client).filter((e) => e.text === "hi")).toHaveLength(1);

		seed(client);
		await expect(
			sendWithRollback(
				client,
				{ req: req("c_test0005"), agentId: "a" },
				async () => {
					throw new Error("x");
				},
			),
		).rejects.toThrow();
		localSend(localId("c_test0005"))!.discard();
		expect(events(client).map((e) => e.id)).toEqual(["1"]);
		expect(localSend(localId("c_test0005"))).toBeNull();

		await expect(
			sendWithRollback(
				client,
				{ req: req("c_test0006"), agentId: "a" },
				async () => {
					throw new ProveCancelled();
				},
			),
		).rejects.toThrow();
		await sendWithRollback(
			client,
			{ req: req("c_test0007"), agentId: "a" },
			async () => ({ ...ok(), reconfirm: "drift", drift: true }),
		);
		seed(client, { available: false });
		await sendWithRollback(
			client,
			{ req: req("c_test0008"), agentId: "a" },
			async () => ok(),
		);
		seed(client);
		await sendWithRollback(
			client,
			{ req: { ...req("c_test0009"), viaParent: true }, agentId: "a" },
			async () => ok(),
		);
		expect(events(client).map((e) => e.id)).toEqual(["1"]);
		expect(localSend(localId("c_test0006"))).toBeNull();

		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const s1 = sendWithRollback(
			client,
			{ req: req("c_test0010", "one"), agentId: "a" },
			async () => {
				await gate.promise;
				order.push("one");
				return ok("m10");
			},
		);
		const s2 = sendWithRollback(
			client,
			{ req: req("c_test0011", "two"), agentId: "a" },
			async () => {
				order.push("two");
				return ok("m11");
			},
		);
		expect(events(client).map((e) => e.text)).toEqual(["1", "one", "two"]);
		gate.resolve();
		await Promise.all([s1, s2]);
		expect(order).toEqual(["one", "two"]);
		expect(QUEUE_WAIT_MS).toBeLessThanOrEqual(15_000);

		const local = ev(localId("c_old"), 0, { role: "user", text: "hi" });
		for (const [st, len] of [
			["sending", 1],
			["failed", 1],
			["sent", 0],
			[null, 0],
		] as const)
			expect(reconcileLocal([local], LOCAL_TTL_MS + 1, () => st)).toHaveLength(
				len,
			);
	});

	test("stop & decide: non-optimistic, delayed turn preservation, and refused rollback", async () => {
		const { client } = rig();
		const busy = row("a", { state: "busy" });
		client.setQueryData(keys.agent("a"), busy);
		client.setQueryData(keys.recent(), { items: [busy] });
		let during = { state: "", stopping: false };
		await stopConfirmed(client, busy, async () => {
			during = {
				state: client.getQueryData<AgentRow>(keys.agent("a"))!.state,
				stopping: isStopping("a"),
			};
			return { agentId: "a", result: "interrupted", via: "test" } as StopResult;
		});
		expect(during).toEqual({ state: "busy", stopping: true });
		expect([
			isStopping("a"),
			client.getQueryData<AgentRow>(keys.agent("a"))!.state,
			client.getQueryData<{ items: AgentRow[] }>(keys.recent())!.items[0]!
				.state,
		]).toEqual([false, "idle", "idle"]);

		const first = row("a", { state: "busy", status: "busy", stateSince: 10 });
		for (const next of [
			row("a", { state: "busy", status: "busy", stateSince: 11 }),
			row("a", {
				state: "needs-you",
				status: "busy",
				stateSince: 12,
				needsYou: { reason: "approval", since: 12, detail: "Review" },
			}),
		]) {
			client.setQueryData(keys.agent("a"), first);
			await stopConfirmed(client, first, async () => {
				client.setQueryData(keys.agent("a"), next);
				return { agentId: "a", result: "interrupted", via: "extension" };
			});
			expect(client.getQueryData(keys.agent("a"))).toEqual(next);
		}

		client.setQueryData(keys.agent("a"), busy);
		await expect(
			stopConfirmed(client, busy, async () => {
				throw new Error("Face ID cancelled");
			}),
		).rejects.toThrow();
		await stopConfirmed(
			client,
			busy,
			async () =>
				({ agentId: "a", result: "not-running", via: "test" }) as StopResult,
		);
		expect(client.getQueryData<AgentRow>(keys.agent("a"))!.state).toBe("busy");
		expect(isStopping("a")).toBe(false);

		const attentionItem = {
			id: "x",
			kind: "approval" as const,
			agent: row("a"),
			title: "Approval",
			createdAt: 1,
			approval: { requestId: "r1" } as Approval,
		};
		client.setQueryData<AttentionList>(keys.attention(), {
			items: [attentionItem],
			total: 1,
		});
		let duringAtt = -1;
		const dec = await decideConfirmed(
			client,
			{ requestId: "r1", decision: "allow-once" },
			async (_id, _d, opts) => {
				opts?.onStep?.("send");
				duringAtt = client.getQueryData<AttentionList>(keys.attention())!.items
					.length;
				return {
					won: true,
					approval: { requestId: "r1", outcome: "Allowed once" },
				} as DecideResponse;
			},
		);
		expect([
			duringAtt,
			dec.approval.outcome,
			client.getQueryData<Approval>(keys.approval("r1"))?.outcome,
			client.getQueryData<AttentionList>(keys.attention())!.items.length,
		]).toEqual([1, "Allowed once", "Allowed once", 1]);
		await expect(
			decideConfirmed(
				client,
				{ requestId: "r1", decision: "allow-once" },
				async () => {
					throw new Error("refused");
				},
			),
		).rejects.toThrow("refused");
		expect(
			client.getQueryData<AttentionList>(keys.attention())!.items,
		).toHaveLength(1);
	});
});

describe("prefetch, SSE fetch transport & failure kinds", () => {
	test("opening bypasses hover, caps in-flight fetches, and adds no observer", async () => {
		const { client } = rig();
		const hover = Promise.withResolvers<Response>(),
			opening = Promise.withResolvers<Response>(),
			subscribed = Promise.withResolvers<void>();
		const calls: string[] = [];
		await withFetch(
			async (input: RequestInfo | URL) => {
				const url = String(input);
				if (!url.includes("/transcript")) return Response.json(row("a"));
				calls.push(url);
				return url.includes("stream=attached")
					? opening.promise
					: hover.promise;
			},
			async () => {
				try {
					const key = keys.transcript("a");
					const prefetch = createPrefetcher(
						client,
						() => subscribed.promise,
						undefined,
						() => "attached",
					);
					expect([prefetch("a"), prefetch("a", undefined, true)]).toEqual([
						true,
						true,
					]);
					expect(calls).toHaveLength(2);
					expect(calls[0]).not.toContain("stream=");
					expect(calls[1]).toContain("stream=attached");
					const ready = Promise.withResolvers<void>();
					const off = client
						.getQueryCache()
						.subscribe(() => client.getQueryData(key) && ready.resolve());
					opening.resolve(
						Response.json({ events: [ev("active", 1)], cursor: null }),
					);
					await ready.promise;
					off();
					hover.resolve(
						Response.json({ events: [ev("hover", 2)], cursor: null }),
					);
					expect(
						client.getQueryData<TranscriptData>(key)?.events.map((e) => e.id),
					).toEqual(["active"]);
				} finally {
					subscribed.resolve();
				}
			},
		);

		const c2 = rig().client,
			pCalls: string[] = [],
			gates: (() => void)[] = [];
		await withFetch(
			async (input: RequestInfo | URL) => {
				const u = String(input);
				pCalls.push(u.replace(/^.*\/api\/v1/, ""));
				await new Promise<void>((r) => gates.push(r));
				const body = u.includes("/transcript")
					? txData([ev("e1", 1)])
					: row(u.split("/agents/")[1]!.split("?")[0]!.split("/")[0]!);
				return Response.json(body);
			},
			async () => {
				const prefetch = createPrefetcher(c2, async () => {});
				expect([
					prefetch("a", 0),
					prefetch("a", 1),
					prefetch("b", 2),
					prefetch("c", 3),
				]).toEqual([true, false, true, false]);
				for (let i = 0; i < 2; i++) {
					await tick(5);
					for (const g of gates.splice(0)) g();
				}
				await tick(5);
				expect(pCalls.filter((c) => c.startsWith("/agents/a"))).toHaveLength(2);
				expect(
					c2.getQueryData<TranscriptData>(keys.transcript("a"))?.events[0]?.id,
				).toBe("e1");
				expect(c2.getQueryData<AgentRow>(keys.agent("a"))?.id).toBe("a");
				expect(
					c2
						.getQueryCache()
						.find({ queryKey: keys.transcript("a") })
						?.getObserversCount(),
				).toBe(0);
				expect(prefetch("c", 4)).toBe(true);
			},
		);
	});

	test("openEvents resumes with Last-Event-ID, retries stalled pre-header, reopens half-open", async () => {
		const calls: (string | null)[] = [];
		let n = 0;
		await withFetch(
			async (_url: string, init: RequestInit) => {
				const h = init.headers as Record<string, string>;
				calls.push(h["Last-Event-ID"] ?? null);
				const first = n++ === 0;
				const body = new ReadableStream<Uint8Array>({
					start(c) {
						const enc = new TextEncoder();
						if (first) {
							c.enqueue(
								enc.encode(
									'id: b.s1.1\nevent: ready\ndata: {"streamId":"s1","bootId":"b","resumed":false}\n\n',
								),
							);
							c.enqueue(enc.encode('id: b.s1.2\nevent: gap\ndata: {"reason":'));
							c.enqueue(enc.encode('"expired"}\n\n'));
							c.close();
						}
					},
				});
				return new Response(body, { status: 200 });
			},
			async () => {
				const got: ServerEvent[] = [],
					states: string[] = [];
				const conn = openEvents({
					onEvent: (e) => got.push(e),
					onState: (s) => states.push(s),
				});
				await until(() => calls.length >= 2, 10_000, "reconnect");
				conn.close();
				expect(got.map((e) => e.type)).toEqual(["ready", "gap"]);
				expect(states.slice(0, 2)).toEqual(["open", "retrying"]);
				expect(calls).toEqual([null, "b.s1.2"]);
			},
		);

		const retry = Promise.withResolvers<void>();
		let attempts = 0,
			aborted = 0;
		await withFetch(
			(_url: unknown, init?: RequestInit) => {
				if (++attempts === 2) retry.resolve();
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener("abort", () => {
						aborted++;
						reject(new DOMException("aborted", "AbortError"));
					});
				});
			},
			async () => {
				const states: string[] = [];
				const conn = openEvents(
					{ onEvent: () => {}, onState: (s) => states.push(s) },
					50,
				);
				try {
					await retry.promise;
				} finally {
					conn.close();
				}
				expect(aborted).toBe(2);
				expect(states).toEqual(["retrying", "closed"]);
			},
		);

		let halfCalls = 0;
		await withFetch(
			async (_url: string, init: RequestInit) => {
				halfCalls++;
				const body = new ReadableStream<Uint8Array>({
					start(c) {
						c.enqueue(new TextEncoder().encode(": keepalive\n\n"));
						init.signal?.addEventListener("abort", () =>
							c.error(new DOMException("aborted", "AbortError")),
						);
					},
				});
				return new Response(body, { status: 200 });
			},
			async () => {
				const states: string[] = [];
				const conn = openEvents(
					{ onEvent: () => {}, onState: (s) => states.push(s) },
					50,
				);
				await until(() => halfCalls >= 2, 10_000, "half-open reconnect");
				conn.close();
				expect(states.slice(0, 2)).toEqual(["open", "retrying"]);
			},
		);
	}, 30_000);

	test("failureKind & retryAfterMs classification", () => {
		const body = (code?: string) =>
			code ? { error: { code, message: "" } } : null;
		for (const [status, code, want] of [
			[403, "not_owner", "forbidden"],
			[403, undefined, "forbidden"],
			[403, "bad_origin", "http"],
			[503, "identity_unavailable", "http"],
			[503, undefined, "daemon-down"],
		] as const)
			expect(failureKind(status, body(code))).toBe(want);

		const h = (v: string | null) => ({
			headers: new Headers(v ? { "Retry-After": v } : {}),
		});
		for (const [v, fb, want] of [
			["2", 500, 2000],
			[null, 500, 500],
			["999", 500, 15_000],
		] as const)
			expect(retryAfterMs(h(v), fb)).toBe(want);
	});
});
