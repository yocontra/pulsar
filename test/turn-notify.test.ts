import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import { EventHub } from "../src/http/events.ts";
import type { PushPayload } from "../src/http/wire.ts";
import type { Principal } from "../src/service/caller.ts";
import { CatchUp } from "../src/service/catch-up.ts";
import type { ServiceEvents } from "../src/service/events.ts";
import { Interest } from "../src/service/interest.ts";
import { Store } from "../src/store.ts";
import type { ResolvedTranscript } from "../src/transcripts/tailer.ts";
import {
	claudeTurnFailed,
	codexTurnFailed,
	piTurnFailed,
	turnError,
} from "../src/transcripts/turn-outcome.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { until, withTempDir } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";
import { browser, decrypt } from "./push-crypto.ts";

const FIX = join(import.meta.dir, "fixtures", "turns"),
	fx = (name: string) => readFileSync(join(FIX, name), "utf8"),
	sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
	user: Principal = { kind: "human", login: "me@x", node: "phone" },
	pair = (key: string, at: number, text: string): TranscriptEvent[] => [
		{ id: `${key}-prompt`, ts: at, role: "user", kind: "text", text: "Prompt" },
		{ id: `${key}-answer`, ts: at + 1, role: "assistant", kind: "text", text },
	],
	cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

function setup(
	opts: { resolve?: (agent: Agent) => ResolvedTranscript | null } = {},
) {
	let pushNow = Date.UTC(2026, 0, 1, 2);
	const files = new Map<string, string>(),
		sent: Array<{ headers: Record<string, string>; body: Uint8Array }> = [],
		rig = createServiceRig({
			prefix: "turns",
			tempDir: true,
			db: ":memory:",
			service: (dir) => ({
				approvals: { probe: () => null },
				push: {
					keyFile: join(dir!, "vapid.json"),
					now: () => pushNow,
					send: async (_u, init) => {
						sent.push({ headers: init.headers, body: init.body });
						return { status: 201 };
					},
				},
				turns: { graceMs: 40 },
				transcripts: {
					resolve: (agent) => {
						if (opts.resolve) return opts.resolve(agent);
						const path = agent.sessionId
							? files.get(agent.sessionId)
							: undefined;
						return path
							? {
									source: { kind: "file", path },
									parse: (driverFor("pi") as HarnessDriver).transcript!.parse,
								}
							: null;
					},
				},
			}),
		}),
		{ service, dir } = rig;
	service.registry.idleSettleMs = 30;
	service.start();
	const turns: ServiceEvents["agent:turn"][] = [],
		notices: ServiceEvents["notify"][] = [];
	service.events.on("agent:turn", (t) => turns.push(t));
	service.events.on("notify", (n) => notices.push(n));
	cleanups.push(rig.close);
	const pi = (sessionId: string, log?: string) => {
		if (log) {
			const file = join(dir!, `${sessionId}.jsonl`);
			copyFileSync(join(FIX, log), file);
			files.set(sessionId, file);
		}
		return rig.seedAgent({ harness: "pi", sessionId });
	};
	return {
		service,
		sent,
		turns,
		notices,
		pi,
		flush: async () => {
			pushNow += 60000;
			await service.push.queue.tick();
		},
	};
}

test("turnError, turnFailed per harness, migration & interest window", () => {
	expect(turnError(fx("claude-failed.jsonl"))).toBe(
		"You've hit your weekly limit",
	);
	expect(turnError(fx("codex-failed.jsonl"))).toContain(
		"model is not supported",
	);
	expect([
		turnError(fx("pi-failed.jsonl")),
		turnError(fx("codex-finished.jsonl")),
		claudeTurnFailed(fx("claude-failed.jsonl")),
		claudeTurnFailed(fx("claude-retried.jsonl")),
		codexTurnFailed(fx("codex-failed.jsonl")),
		codexTurnFailed(fx("codex-finished.jsonl")),
		piTurnFailed(fx("pi-failed.jsonl")),
		piTurnFailed(fx("pi-aborted.jsonl")),
		["claude", "codex", "pi", "omp"].map(
			(h) => (driverFor(h) as HarnessDriver).transcript?.turnFailed,
		),
	]).toEqual([
		"This request would exceed your account's rate limit.",
		null,
		true,
		false,
		true,
		false,
		true,
		false,
		[claudeTurnFailed, codexTurnFailed, piTurnFailed, piTurnFailed],
	]);

	withTempDir("pulsar-turns-db-", (dir) => {
		const file = join(dir, "pulsar.db");
		let s = new Store(file);
		s.db
			.prepare(
				"INSERT INTO push_subscriptions (endpoint, p256dh, auth, login, created_at) VALUES ('https://web.push.apple.com/old', 'k', 'a', 'me', 1)",
			)
			.run();
		s.db.exec("ALTER TABLE push_subscriptions DROP COLUMN turns");
		s.close();
		s = new Store(file);
		expect(
			s.db.prepare("SELECT turns, in_app FROM push_subscriptions").get(),
		).toEqual({ turns: null, in_app: 1 });
		s.close();
		const mem = new Store(":memory:");
		let now = 1_000_000;
		const i = new Interest({ store: mem, now: () => now, windowMs: 1000 });
		i.note("claude:a");
		expect(i.has("claude:a")).toBe(true);
		now += 1001;
		expect(i.has("claude:a")).toBe(false);
		mem.close();
	});
});

describe("turn rules, CatchUp, notifications & pushes", () => {
	test("CatchUp: unread clients/gone & seeded+live merge", async () => {
		const { service, pi } = setup(),
			a = pi("history"),
			emitTurn = (at: number) =>
				service.events.emit("agent:turn", {
					agentId: a.id,
					kind: "finished",
					at,
					summary: { text: "Done", event: String(at) },
				});
		emitTurn(1);
		emitTurn(2);
		const feed = service.catchUp;
		expect(feed.list("owner").map((t) => t.at)).toEqual([2]);
		emitTurn(3);
		feed.read("owner", a.id, 2);
		service.registry.setStatus(a, "gone");
		expect([
			feed.list("owner").map((t) => t.event),
			feed.list("other").map((t) => t.at),
		]).toEqual([["3"], [3]]);

		const remote: Agent = {
			...pi("placeholder"),
			id: "home/pi:pid:123",
			pid: 123,
			sessionId: null,
			status: "idle",
			meta: { catchUpConversation: "pi:original-conversation" },
		};
		let now = 120_000,
			snapshot = pair("first", 10, "Seed text");
		const requested: string[] = [],
			src = {
				page: async (id: string) => {
					requested.push(id);
					return { available: true, events: snapshot, cursor: null };
				},
			},
			f2Store = new Store(":memory:");
		cleanups.push(() => f2Store.close());
		const f2 = new CatchUp(f2Store, () => now),
			id = "home/pi:original-conversation";
		await f2.seed([remote, remote], src, user);
		expect(requested).toEqual([id]);
		f2.record(remote, 100, {
			text: "Live final text",
			event: "first-final",
			turnId: "first-prompt",
			resultAt: 15,
		});
		expect(f2.list("owner")).toMatchObject([
			{ id, at: 11, text: "Live final text", event: "first-final" },
		]);
		f2.read("owner", id, 11);
		now += 61_000;
		snapshot = [...snapshot, ...pair("second", 20, "Second result")];
		await f2.seed([remote], src, user);
		expect(f2.list("owner")).toMatchObject([
			{ id, text: "Second result", at: 21 },
		]);
	});

	test("poll transcripts, suppressions, EventHub & turn pushes", async () => {
		const events = pair("first", 10, "Completed from a poll"),
			poll = setup({
				resolve: () => ({
					source: {
						kind: "poll",
						fetch: async () => ({ events, cursor: null }),
					},
					parse: () => [],
				}),
			}),
			polled = poll.pi("polled"),
			cycle = (svc: typeof poll.service, ag: Agent) => {
				svc.registry.setStatus(ag, "busy");
				svc.registry.setStatus(ag, "idle");
			};
		cycle(poll.service, polled);
		await until(() => poll.turns.length === 1);
		expect(poll.turns[0]).toMatchObject({
			kind: "finished",
			summary: { turnId: "first-prompt", event: "first-answer" },
		});

		const t1 = setup(),
			bad = t1.pi("bad", "pi-failed.jsonl");
		cycle(t1.service, bad);
		await until(() => t1.turns.length === 1, 2000);
		expect(t1.turns[0]?.kind).toBe("failed");

		const { service, notices, sent, flush, pi } = setup(),
			quiet = pi("quiet"),
			mine = pi("mine");
		service.app.onOperatorSend([mine.id]);
		cycle(service, quiet);
		cycle(service, mine);
		await until(() => notices.length === 1, 2000);
		await sleep(10);
		expect(notices.map((n) => n.agentId)).toEqual([mine.id]);

		const openMe = pi("open-me"),
			hub = new EventHub(service, { coalesceMs: 600_000 });
		hub.start();
		cleanups.unshift(() => hub.stop());
		const reader = hub.open("me@x", null).getReader(),
			next = async () => new TextDecoder().decode((await reader.read()).value),
			streamId = /"streamId":"([^"]+)"/.exec(await next())![1]!;
		hub.watchSession(streamId, "me@x", openMe.id);
		expect(service.interest.has(openMe.id)).toBe(false);
		hub.setSubscription(
			streamId,
			"me@x",
			{
				expanded: [],
				window: null,
				session: openMe.id,
				query: null,
				results: null,
				receipts: [],
			},
			{ opened: true },
		);
		expect(service.interest.has(openMe.id)).toBe(true);
		service.events.emit("notify", {
			kind: "finished",
			agentId: openMe.id,
			at: 1,
		});
		let text = "";
		while (!text.includes("event: notify")) text += await next();
		expect(text).toContain(`"agentId":"${openMe.id}"`);
		await reader.cancel();

		const both = browser(),
			off = browser();
		service.push.subscribe(user, {
			endpoint: "https://web.push.apple.com/both",
			keys: both.keys,
		});
		expect(
			service.push.settings(user, {
				endpoint: "https://web.push.apple.com/both",
				turns: "both",
				policy: { quiet: false },
			}).turns,
		).toBe("both");
		service.push.subscribe(user, {
			endpoint: "https://web.push.apple.com/off",
			keys: off.keys,
		});
		service.push.settings(user, {
			endpoint: "https://web.push.apple.com/off",
			turns: "off",
		});
		expect(sent).toHaveLength(0);
		sent.length = 0;
		service.events.emit("notify", {
			kind: "failed",
			agentId: "pi:s1",
			at: Date.now(),
			summary: { error: "API Error: 500 upstream" },
		});
		await flush();
		expect(sent).toHaveLength(1);
		const s0 = sent[0]!;
		expect([s0.headers.Topic, s0.headers.Urgency]).toEqual([
			expect.stringMatching(/^[\w-]{22}$/),
			"high",
		]);
		const payload = JSON.parse(
				decrypt(Buffer.from(s0.body), both.priv, both.auth).toString(),
			) as PushPayload,
			ref = (payload as { ref: string }).ref;
		expect(payload).toEqual({
			kind: "failed",
			ref,
			title: "An agent stopped with an error",
			body: "The model service returned an error (500).",
			tag: `agent:${ref}`,
			url: "/#/a/pi%3As1",
			sound: true,
		});
		expect(service.push.turnAgent(user, ref)).toEqual({ agentId: "pi:s1" });
		expect(() => service.push.turnAgent(user, "nope")).toThrow("too old");
		sent.length = 0;
		service.events.emit("notify", {
			kind: "finished",
			agentId: "pi:s1",
			at: Date.now(),
		});
		await flush();
		expect(sent).toHaveLength(1);
		expect([sent[0]!.headers.Topic, sent[0]!.headers.Urgency]).toEqual([
			ref,
			"normal",
		]);
	});
});
