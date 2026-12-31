import "./window-shim.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { focusManager, hashKey, QueryClient } from "@tanstack/react-query";
import { failureKind, openEvents, retryAfterMs } from "../src/api/client.ts";
import type {
	AgentRow,
	Approval,
	AttentionList,
	DecideResponse,
	SendRequest,
	SendResult,
	ServerEvent,
	StopResult,
	SubagentRow,
	TranscriptEvent,
	TreeNode,
} from "../src/api/types.ts";
import { keys } from "../src/data/keys.ts";
import { LiveSync, type Transport } from "../src/data/live.ts";
import {
	decideConfirmed,
	localId,
	sendWithRollback,
	stopConfirmed,
} from "../src/data/mutations.ts";
import { observeLive } from "../src/data/observe.ts";
import {
	applyListUpdate,
	applyTranscriptLive,
	applyTranscriptPage,
	type ListData,
	type TranscriptData,
	transcriptPending,
} from "../src/data/patch.ts";
import { isStopping, localSend } from "../src/data/pending.ts";
import { transcriptDef } from "../src/data/queries.ts";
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
	},
	tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 10_000) {
	const end = performance.now() + timeoutMs;
	while (!cond()) {
		if (performance.now() > end)
			throw new Error(`timed out after ${timeoutMs} ms`);
		await tick(5);
	}
}
interface Rig {
	client: QueryClient;
	live: LiveSync;
	emit: (e: ServerEvent) => void;
	state: (s: "open" | "retrying" | "closed") => void;
}
const rigs: Rig[] = [];
function rig(): Rig {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: 0 } },
	});
	client.mount();
	let handlers: Parameters<Transport>[0] | null = null;
	const live = new LiveSync({
			client,
			debounceMs: 0,
			frame: (fn) => fn(),
			transport: ((h) => {
				handlers = h;
				return { close: () => h.onState("closed") };
			}) as Transport,
			subscribe: async () => true,
		}),
		r: Rig = {
			client,
			live,
			emit: (e) => handlers?.onEvent(e),
			state: (s) => handlers?.onState(s),
		};
	rigs.push(r);
	return r;
}
async function connect(r: Rig) {
	r.live.start();
	r.state("open");
	r.emit({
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
	): TranscriptData => ({ events, cursor: null, available: true, ...over }),
	list = (
		items: TreeNode[],
		nextCursor: string | null = null,
	): ListData<TreeNode> => ({ items, nextCursor, total: items.length });

describe("LiveSync, patching, mutations & SSE", () => {
	test("initial fetch race, live patches, transcript merges & 20-cap", async () => {
		const r = rig();
		await connect(r);
		const { client, live } = r,
			history = Promise.withResolvers<Response>();
		await withFetch(
			() => history.promise,
			async () => {
				const req = transcriptDef(
					client,
					"a",
					async () => {},
					(ag, fn) =>
						live.on("transcript", (b) => b.agentId === ag && fn(b.events)),
				).queryFn({ signal: new AbortController().signal });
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
				expect([merged.events.map((e) => e.id), merged.cursor]).toEqual([
					["history", "live"],
					"123",
				]);
			},
		);

		const k = keys.tree("machines", "", "needs"),
			a = row("a");
		client.setQueryData(k, list([leaf("a"), leaf("b")]));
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
		client.setQueryData(keys.agent("a"), a);
		client.setQueryData(keys.recent(), { items: [a, row("b")] });
		live.onEvent({
			type: "agent",
			data: { id: "a", agent: row("a", { state: "busy" }), full: false },
		});
		expect([
			client.getQueryData<ListData<TreeNode>>(k)!.items.map((n) => n.id),
			client.getQueryData<AgentRow>(keys.agent("a"))!.state,
			client.getQueryData<{ items: AgentRow[] }>(keys.recent())!.items[0]!
				.state,
		]).toEqual([["n:new", "n:b"], "busy", "busy"]);

		const held = txData(
				[ev("x", 1, { text: "par" }), ev("y", 2, { text: "live, newer" })],
				{ cursor: "c" },
			),
			pg = txData(
				[ev("x", 1, { text: "partial done" }), ev("y", 2, { text: "page" })],
				{ cursor: "c2" },
			),
			unsup = applyTranscriptPage(
				undefined,
				{ events: [], cursor: null, available: false, missing: "unsupported" },
				false,
			),
			dCap = deriveSubscription(
				Array.from({ length: 25 }, (_, i) => ({
					key: ["git", "status", `a${i}`],
					seq: i,
				})),
			);
		expect([
			applyTranscriptPage(held, pg, false, new Set(["y"])).events.map(
				(e) => e.text,
			),
			applyTranscriptPage(held, pg, true, new Set()).events.map((e) => e.text),
			unsup.missing,
			transcriptPending(unsup),
			applyTranscriptLive(unsup, [ev("a", 1)]).available,
			dCap.sub.git!.length,
			dCap.sub.git!.includes("a24"),
			dCap.covered.has(hashKey(["git", "status", "a0"])),
		]).toEqual([
			["partial done", "live, newer"],
			["par", "live, newer"],
			"unsupported",
			false,
			true,
			20,
			true,
			false,
		]);
	});

	test("gap fallback, optimistic writes, SSE & errors", async () => {
		const r = rig();
		await connect(r);
		const { client, live } = r;
		client.setQueryData(["usage", "7d"], { v: 1 });
		live.onEvent({ type: "usage", data: { at: 1 } });
		expect(client.getQueryState(["usage", "7d"])!.isInvalidated).toBe(true);

		let txA = 0;
		const oA = observeLive(client, live, {
			queryKey: keys.transcript("a"),
			queryFn: async () => {
				txA++;
				return txData([]);
			},
			poll: false,
		});
		await tick(5);
		r.emit({
			type: "gap",
			data: { reason: "overflow", topic: "transcript", agent: "a" },
		});
		await tick(5);
		expect(txA).toBe(2);
		oA.stop();

		const ok = (messageId = "m1"): SendResult => ({
				messageId,
				total: 1,
				machines: 1,
				breakdown: [],
				counts: { delivered: 1 },
			}),
			req = (clientId: string, body = "hi"): SendRequest => ({
				ids: ["a"],
				body,
				clientId,
			});
		client.setQueryData(keys.transcript("a"), txData([ev("1", 1)]));
		let during: string | null = null;
		await sendWithRollback(
			client,
			{ req: req("c_test0001"), agentId: "a" },
			async () => {
				during = localSend(localId("c_test0001"))?.state ?? null;
				return ok();
			},
		);
		expect([during, localSend(localId("c_test0001"))?.state]).toEqual([
			"sending",
			"sent",
		]);
		live.onEvent({
			type: "transcript",
			data: {
				agent: "a",
				events: [
					ev("real1", Date.now(), {
						role: "user",
						text: "hi",
						pulsar: { sender: "operator", messageId: "m1" },
					}),
				],
			},
		});
		expect(
			client
				.getQueryData<TranscriptData>(keys.transcript("a"))!
				.events.map((e) => e.id),
		).toEqual(["1", "real1"]);

		for (const state of [
			"expected",
			"queued",
			"held",
			"sent",
			"localQueued",
			"unknown",
		] as const) {
			const clientId = `c_${state}`;
			const events = () =>
				client.getQueryData<TranscriptData>(keys.transcript("a"))!.events;
			const queueExpected = state === "expected";
			await sendWithRollback(
				client,
				{ req: req(clientId, "deferred"), agentId: "a", queueExpected },
				async () => {
					expect(events().some((e) => e.text === "deferred")).toBe(false);
					if (state === "expected") return ok();
					if (state === "localQueued")
						return { ...ok(), localQueued: true, messageId: undefined };
					return { ...ok(`m_${state}`), counts: { [state]: 1 } };
				},
			);
			expect(localSend(localId(clientId))).toBeNull();
			expect(events().some((e) => e.text === "deferred")).toBe(false);
		}
		// A native echo may beat the POST response. Do not append a second copy.
		await sendWithRollback(
			client,
			{ req: req("c_echo", "early"), agentId: "a" },
			async () => {
				live.onEvent({
					type: "transcript",
					data: {
						agent: "a",
						events: [
							ev("native", Date.now(), {
								role: "user",
								text: "early",
								pulsar: { sender: "operator", messageId: "m_early" },
							}),
						],
					},
				});
				return ok("m_early");
			},
		);
		expect(
			client
				.getQueryData<TranscriptData>(keys.transcript("a"))!
				.events.filter((e) => e.text === "early")
				.map((e) => e.id),
		).toEqual(["native"]);
		let fail = true;
		await expect(
			sendWithRollback(
				client,
				{ req: req("c_test0004"), agentId: "a" },
				async () => {
					if (fail) throw new Error("offline");
					return ok("m4");
				},
			),
		).rejects.toThrow("offline");
		const fid = localId("c_test0004");
		expect(localSend(fid)).toMatchObject({ state: "failed", error: "offline" });
		fail = false;
		localSend(fid)!.retry();
		await tick(10);
		expect(localSend(fid)?.state).toBe("sent");

		const busy = row("a", { state: "busy" });
		client.setQueryData(keys.agent("a"), busy);
		await stopConfirmed(client, busy, async () => {
			expect(isStopping("a")).toBe(true);
			return { agentId: "a", result: "interrupted", via: "test" } as StopResult;
		});
		expect([
			isStopping("a"),
			client.getQueryData<AgentRow>(keys.agent("a"))!.state,
		]).toEqual([false, "idle"]);

		client.setQueryData<AttentionList>(keys.attention(), {
			items: [
				{
					id: "x",
					kind: "approval",
					agent: row("a"),
					title: "A",
					createdAt: 1,
					approval: { requestId: "r1" } as Approval,
				},
			],
			total: 1,
		});
		const dec = await decideConfirmed(
			client,
			{ requestId: "r1", decision: "allow-once" },
			async () =>
				({
					won: true,
					approval: { requestId: "r1", outcome: "Allowed once" },
				}) as DecideResponse,
		);
		expect([
			dec.approval.outcome,
			client.getQueryData<Approval>(keys.approval("r1"))?.outcome,
		]).toEqual(["Allowed once", "Allowed once"]);

		const calls: (string | null)[] = [];
		let n = 0;
		await withFetch(
			async (u: string, init: RequestInit) => {
				if (!u.includes("/events")) return Response.json({});
				calls.push(
					(init.headers as Record<string, string>)["Last-Event-ID"] ?? null,
				);
				const first = n++ === 0;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(c) {
							if (first) {
								c.enqueue(
									new TextEncoder().encode(
										'id: b.s1.1\nevent: ready\ndata: {"streamId":"s1","bootId":"b","resumed":false}\n\nid: b.s1.2\nevent: gap\ndata: {"reason":"expired"}\n\n',
									),
								);
								c.close();
							}
						},
					}),
					{ status: 200 },
				);
			},
			async () => {
				const got: ServerEvent[] = [],
					conn = openEvents({ onEvent: (e) => got.push(e), onState: () => {} });
				await until(() => calls.length >= 2);
				conn.close();
				expect([got.map((e) => e.type), calls]).toEqual([
					["ready", "gap"],
					[null, "b.s1.2"],
				]);
			},
		);

		expect([
			failureKind(403, { error: { code: "not_owner", message: "" } }),
			retryAfterMs({ headers: new Headers({ "Retry-After": "999" }) }, 500),
		]).toEqual(["forbidden", 15_000]);
	});

	test("a page after a missed span replaces the old window, also with live events", () => {
		const span = (from: number, to: number) =>
			Array.from({ length: to - from + 1 }, (_, i) =>
				ev(`e${from + i}`, from + i),
			);
		const page = txData(span(251, 300), { cursor: "c251" });
		// One live event is in the page, one is newer than the page.
		for (const live of [ev("e300", 300), ev("e301", 301)]) {
			const held = applyTranscriptLive(txData(span(1, 50), { cursor: "c1" }), [
				live,
			]);
			const touched = new Set([live.id]);
			const next = applyTranscriptLive(
				applyTranscriptPage(held, page, false, touched),
				[live],
			);
			expect([next.events[0]!.id, next.cursor]).toEqual(["e251", "c251"]);
			expect(next.events.at(-1)!.id).toBe(live.id);
		}
	});

	test("a changed row drops the fields that the server no longer sends", () => {
		const { client, live } = rig();
		const sub = { id: "a/sub:1", state: "running" } as SubagentRow;
		client.setQueryData(keys.subagents("a"), {
			items: [{ ...sub, needsYou: true }],
			nextCursor: null,
			total: 1,
		});
		client.setQueryData(keys.subagent(sub.id), { ...sub, needsYou: true });
		live.onEvent({
			type: "subagents",
			data: {
				agentId: "a",
				full: false,
				items: [sub],
				removed: [],
				order: [sub.id],
				total: 1,
			},
		});
		expect(
			client.getQueryData<ListData<SubagentRow>>(keys.subagents("a"))!.items,
		).toEqual([sub]);
		expect(client.getQueryData<SubagentRow>(keys.subagent(sub.id))).toEqual(
			sub,
		);
	});

	test("list updates move held rows to the server order", () => {
		const [a, b, c] = ["a", "b", "c"].map((id) => leaf(id));
		const isLeaf = (n: TreeNode) => !!n.agent;
		const update = (ids: string[], order = ids.map((id) => `n:${id}`)) => ({
			full: false,
			items: [],
			removed: [],
			order,
			total: order.length,
		});
		const held = { items: [a!, b!, c!], nextCursor: null, total: 3 };
		const ids = (d: ListData<TreeNode>) => d.items.map((n) => n.label);
		expect(ids(applyListUpdate(held, update(["b", "a", "c"]), isLeaf))).toEqual(
			["b", "a", "c"],
		);
		expect(ids(applyListUpdate(held, update(["b", "a", "c"])))).toEqual([
			"a",
			"b",
			"c",
		]);
		const paged = { items: [a!, b!], nextCursor: "next", total: 3 };
		expect(
			ids(applyListUpdate(paged, update(["c", "b", "a"]), isLeaf)),
		).toEqual(["b", "a"]);
	});

	test("tree and children events reorder held rows only for the sort the server used", () => {
		const { client, live } = rig();
		const held = (ids: string[], nextCursor: string | null = null) => ({
			items: ids.map((id) => ({ ...leaf(id), agent: null })),
			nextCursor,
			total: 3,
		});
		const update = (ids: string[], sort?: "recent" | "name") => ({
			filter: "",
			full: false as const,
			items: [],
			removed: [],
			order: ids.map((id) => `n:${id}`),
			total: 3,
			...(sort ? { sort } : {}),
		});
		const kt = keys.tree("projects", "", "recent"),
			kc = keys.children("m1", "", "recent"),
			kp = keys.children("m2", "", "recent");
		const labels = (k: readonly unknown[]) =>
			client.getQueryData<ListData<TreeNode>>(k)!.items.map((n) => n.label);
		client.setQueryData(kt, held(["a", "b", "c"]));
		client.setQueryData(kc, held(["a", "b", "c"]));
		client.setQueryData(kp, held(["a", "b"], "next"));
		const tree = (ids: string[], sort?: "recent" | "name") =>
			live.onEvent({
				type: "tree",
				data: { group: "projects", ...update(ids, sort) },
			});
		const children = (
			nodeId: string,
			ids: string[],
			sort?: "recent" | "name",
		) =>
			live.onEvent({
				type: "children",
				data: { nodeId, ...update(ids, sort) },
			});
		tree(["c", "a", "b"], "recent");
		children("m1", ["c", "a", "b"], "recent");
		children("m2", ["c", "b", "a"], "recent");
		expect([labels(kt), labels(kc), labels(kp)]).toEqual([
			["c", "a", "b"],
			["c", "a", "b"],
			["b", "a"],
		]);
		tree(["a", "b", "c"]);
		tree(["a", "b", "c"], "name");
		children("m1", ["a", "b", "c"]);
		client.setQueryData(kp, { ...held([]), items: [leaf("a"), leaf("b")] });
		children("m2", ["b", "a"], "name");
		expect([labels(kt), labels(kc), labels(kp)]).toEqual([
			["c", "a", "b"],
			["c", "a", "b"],
			["a", "b"],
		]);
		expect(deriveSubscription([{ key: kt, seq: 1 }]).sub.window).toEqual({
			group: "projects",
			sort: "recent",
		});
	});
});
