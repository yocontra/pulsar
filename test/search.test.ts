import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { MessageSearchResponse } from "../src/http/wire.ts";
import { RpcError } from "../src/rpc.ts";
import {
	type Doc,
	hasFts5,
	INDEX_VERSION,
	MessageIndex,
} from "../src/search/index.ts";
import { REDACTED, redactSecrets } from "../src/search/redact.ts";
import {
	ftsExpression,
	parseQuery,
	type Query,
	score,
	snippet,
} from "../src/search/text.ts";
import { PulsarService } from "../src/service/index.ts";
import { MessageSearch, RETENTION_MS } from "../src/service/message-search.ts";
import { Store } from "../src/store.ts";
import {
	newParseState,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { until, withTempDir } from "./helpers.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";
import {
	jsonl,
	piEntry,
	piSession,
	piToolCall as piTc,
} from "./transcript-builders.ts";

const q = (text: string) => parseQuery(text) as Query;
const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;
const piLine = (
	id: string,
	role: "user" | "assistant",
	text: string,
	ts = Date.now(),
) => jsonl(piEntry(role, text, { id, timestamp: new Date(ts).toISOString() }));

function doc(eventId: string, text: string, extra: Partial<Doc> = {}): Doc {
	return {
		agentId: "pi:a",
		eventId,
		ts: Date.now(),
		role: "agent",
		from: null,
		text,
		cursor: null,
		...extra,
	};
}

function withStore<T>(
	fn: (store: Store) => T | Promise<T>,
	path = ":memory:",
): Promise<T> {
	const store = new Store(path);
	return Promise.resolve(fn(store)).finally(() => store.close());
}

type SearchOpts = Partial<ConstructorParameters<typeof MessageSearch>[0]>;
const makeSearch = (store: Store, over: SearchOpts = {}) =>
	new MessageSearch({
		store,
		transcripts: null as never,
		registry: null as never,
		views: null as never,
		...over,
	});

const makePollSearch = (
	store: Store,
	page: (id: string, cursor: string | null) => Promise<unknown>,
	over: SearchOpts = {},
) =>
	makeSearch(store, {
		registry: { find: () => ({ status: "idle" }) } as never,
		transcripts: { source: async () => ({ kind: "poll" }), page } as never,
		...over,
	});

test("FTS5 presence & plain migration schema", async () => {
	await withStore((store) => {
		const tables = (
			store.db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all() as { name: string }[]
		)
			.map((t) => t.name)
			.filter((n) => n.startsWith("search"))
			.sort();
		expect(tables).toEqual(["search_docs", "search_state"]);
		expect(hasFts5(store.db)).toBe(true);
		expect(new MessageIndex(store.db).kind).toBe("fts5");
	});
});

describe("query text & redaction", () => {
	test("parseQuery, ftsExpression, snippet & score", () => {
		expect(parseQuery("")).toBeNull();
		expect(parseQuery("a b to")).toBeNull();
		expect(parseQuery("fix it")).toEqual({
			terms: ["fix", "it"],
			prefix: true,
			phrase: "fix it",
		});
		expect(parseQuery("fix it ")?.prefix).toBe(false);
		expect(parseQuery("Résumé")?.terms).toEqual(["resume"]);
		expect(ftsExpression(q('auth" OR NEAR(x) *'))).toBe(
			'"auth" "or" "near" "x"',
		);
		expect(ftsExpression(q("deploy fail"))).toBe('"deploy" "fail"*');

		const long = `${"lorem ipsum ".repeat(40)}the deploy failed on staging ${"dolor sit ".repeat(40)}`;
		const s = snippet(q("deploy failed "), long);
		expect(s.text.startsWith("…") && s.text.endsWith("…")).toBe(true);
		expect(s.text.length).toBeLessThanOrEqual(170);
		expect(s.marks.map(([a, b]) => s.text.slice(a, b))).toEqual([
			"deploy",
			"failed",
		]);
		const short = snippet(q("auth"), "<b>Fix</b> the  authentication\nbug");
		expect(short.text).toBe("<b>Fix</b> the authentication bug");
		expect(short.marks.map(([a, b]) => short.text.slice(a, b))).toEqual([
			"authentication",
		]);

		const now = Date.now(),
			p = q("deploy staging "),
			base = { role: "agent", ts: now };
		const inOrder = score(p, { ...base, text: "deploy staging now" }, now);
		const apart = score(p, { ...base, text: "staging, then deploy" }, now);
		const old = score(
			p,
			{ ...base, ts: now - 7 * 864e5, text: "deploy staging now" },
			now,
		);
		const mine = score(
			p,
			{ role: "user", ts: now, text: "deploy staging now" },
			now,
		);
		expect(inOrder).toBeGreaterThan(apart);
		expect(inOrder - old).toBeCloseTo(0.5, 5);
		expect(mine).toBeGreaterThan(inOrder);
	});

	test("redacts tokens, keys, env assignments, URL/Basic auth while keeping prose", () => {
		const secrets: [string, string?][] = [
			["key sk-ant-api03-abcdefghijklmnopqrstuvwx done"],
			["use ghp_abcdefghijklmnopqrstuvwxyz0123 here"],
			["github_pat_11ABCDEFG0123456789_abcdefghijkl"],
			["xoxb-1234567890-abcdefghij"],
			["AKIAABCDEFGHIJKLMNOP"],
			["Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"],
			["PASSWORD=hunter2hunter2", "hunter2hunter2"],
			['"client_secret": "s3cr3tvalue123"'],
			["postgres://admin:supersecret@db.local/app", "supersecret"],
			[
				"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----",
			],
			[
				"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
			],
			["GITHUB_TOKEN=ghx1234567890abcdef", "ghx1234567890abcdef"],
			["DB_PASSWORD=hunter2hunter2", "hunter2hunter2"],
			[
				"AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIbPxRfiCYEXAMPLEKEY",
				"wJalrXUtnFEMIbPxRfiCYEXAMPLEKEY",
			],
			["OPENAI_API_KEY=abcd1234efgh5678ijkl", "abcd1234efgh5678ijkl"],
			["export X_TOKEN=supersecretvalue1", "supersecretvalue1"],
			[
				'curl -H "Authorization: Basic dXNlcjpwYXNzd29yZA==" https://x',
				"dXNlcjpwYXNzd29yZA==",
			],
		];
		for (const [text, secret] of secrets) {
			const out = redactSecrets(text);
			expect(out).toContain(REDACTED);
			if (secret) expect(out).not.toContain(secret);
		}
		expect(redactSecrets("postgres://admin:supersecret@db.local/app")).toBe(
			`postgres://admin:${REDACTED}@db.local/app`,
		);
		expect(redactSecrets("export DB_PASSWORD=hunter2hunter2")).toBe(
			`export DB_PASSWORD=${REDACTED}`,
		);
		for (const text of [
			"the token management code needs a refactor",
			"reset the password flow and add a test",
			"sk-learn is a library",
			"secret: no",
			"a basic implementation of the parser",
			"mytokenizer=whitespace",
		])
			expect(redactSecrets(text)).toBe(text);
	});
});

describe.each(["fts5", "memory"] as const)("index engine: %s", (engine) => {
	let store: Store;
	let index: MessageIndex;
	beforeAll(() => {
		store = new Store(":memory:");
		index = new MessageIndex(store.db, { engine });
	}, 20_000);
	afterAll(() => store.close());

	test("search, accent folding, upsert cursor preservation, prune, forget, clear", async () => {
		expect(index.kind).toBe(engine);
		index.upsert([
			doc("e1", "Fixed the authentication bug in session.ts"),
			doc("e2", "The deploy to staging failed twice"),
			doc("e3", "Café menu: résumé of the day"),
			doc("e4", "authentic sourdough", { agentId: "pi:b" }),
		]);
		const ids = (text: string, agentId?: string) =>
			index
				.find(q(text), agentId ? { agentId } : {})
				.map((d) => d.eventId)
				.sort();
		expect(ids("authent")).toEqual(["e1", "e4"]);
		expect(ids("authent ")).toEqual([]);
		expect(ids("authentication bug")).toEqual(["e1"]);
		expect(ids("deploy auth")).toEqual([]);
		expect(ids("resume cafe")).toEqual(["e3"]);
		expect(ids("authent", "pi:b")).toEqual(["e4"]);
		expect(ids('" OR "auth')).toEqual([]);

		index.upsert([doc("g1", "streaming partial", { cursor: "4096" })]);
		index.upsert([doc("g1", "streaming partial reply about kubernetes")]);
		const [hit] = index.find(q("kubernetes"));
		expect(hit?.eventId).toBe("g1");
		expect(hit?.cursor).toBe("4096");
		expect(index.find(q("streaming"))).toHaveLength(1);
		index.upsert([doc("g1", "rewritten entirely")]);
		expect(index.find(q("kubernetes"))).toEqual([]);
		expect(index.find(q("rewritten")).map((d) => d.eventId)).toEqual(["g1"]);

		index.upsert([
			doc("p1", "ancient history entry", { ts: 1000 }),
			doc("p2", "fresh history entry"),
		]);
		expect(await index.prune(10_000)).toBe(1);
		expect(index.find(q("history")).map((d) => d.eventId)).toEqual(["p2"]);
		await index.forgetAgent("pi:b");
		expect(index.find(q("sourdough"))).toEqual([]);
		expect(index.count("pi:b")).toBe(0);

		index.clear();
		expect(index.count()).toBe(0);
		expect(index.find(q("history"))).toEqual([]);
		index.upsert([doc("c1", "history after clearing")]);
		expect(index.find(q("history")).map((d) => d.eventId)).toEqual(["c1"]);
	});
});

test("index persistence: fallback background load, version bump drop, memory->fts5 upgrade", async () => {
	await withTempDir("pulsar-search-pers-", async (dir) => {
		const loadPath = join(dir, "load.db");
		await withStore((s) => {
			new MessageIndex(s.db, { engine: "fts5" }).upsert(
				Array.from({ length: 2500 }, (_, i) =>
					doc(`l${i}`, `stored row ${i} jaguar`),
				),
			);
		}, loadPath);
		await withStore(async (s) => {
			const idx = new MessageIndex(s.db, { engine: "memory" });
			await until(
				() => idx.find(q("jaguar"), { limit: 5000 }).length === 2500,
				5000,
			);
			expect(idx.find(q("stored 1234 ")).map((d) => d.eventId)).toEqual([
				"l1234",
			]);
		}, loadPath);

		const verPath = join(dir, "ver.db");
		await withStore((s) => {
			new MessageIndex(s.db).upsert([doc("v1", "stored before")]);
			new MessageIndex(s.db).setState("pi:a", { path: "/x", top: 10 });
			s.db.exec(
				"UPDATE meta SET value = '2' WHERE key = 'search_index_version'",
			);
		}, verPath);
		await withStore((s) => {
			const idx = new MessageIndex(s.db);
			expect(idx.count()).toBe(0);
			expect(idx.state("pi:a")).toBeNull();
			const row = s.db
				.prepare("SELECT value FROM meta WHERE key = 'search_index_version'")
				.get() as { value: string };
			expect(row.value).toBe(String(INDEX_VERSION));
			idx.upsert([doc("v2", "stored after")]);
			expect(new MessageIndex(s.db).count()).toBe(1);
		}, verPath);

		const switchPath = join(dir, "switch.db");
		await withStore((s) => {
			new MessageIndex(s.db, { engine: "fts5" }).upsert([
				doc("s1", "written with fts kubernetes"),
			]);
			const fb = new MessageIndex(s.db, { engine: "memory" });
			fb.upsert([doc("s2", "written without fts kubernetes")]);
			fb.upsert([doc("s1", "rewritten without fts helm")]);
		}, switchPath);
		await withStore((s) => {
			const idx = new MessageIndex(s.db);
			expect(idx.kind).toBe("fts5");
			expect(
				idx
					.find(q("kubernetes"))
					.map((d) => d.eventId)
					.sort(),
			).toEqual(["s2"]);
			expect(idx.find(q("helm")).map((d) => d.eventId)).toEqual(["s1"]);
		}, switchPath);
	});
});

describe("message search service", () => {
	let rig: Awaited<ReturnType<typeof createHttpRig>>;
	let dir: string;
	let store: Store;
	let service: PulsarService;
	const files = new Map<string, string>();

	function addAgent(sessionId: string, body: string): Agent {
		const file = join(dir, `${sessionId}.jsonl`);
		writeFileSync(
			file,
			`${jsonl(piSession(sessionId, { cwd: "/work/demo" }))}${body}`,
		);
		files.set(sessionId, file);
		return rig.seedAgent({ sessionId });
	}
	const get = (path: string) => rig.json<MessageSearchResponse>(path);
	const archive = async (agent: Agent) => {
		await get(`/agents/${encodeURIComponent(agent.id)}`);
		service.registry.delete(agent.id);
	};

	beforeAll(async () => {
		rig = await createHttpRig({
			prefix: "search-svc",
			tempDir: true,
			service: {
				search: { backfillMs: 3600_000 },
				transcripts: {
					pollMs: 20,
					resolve: (agent) => {
						const path = agent.sessionId
							? files.get(agent.sessionId)
							: undefined;
						return path ? { source: { kind: "file", path }, parse } : null;
					},
				},
			},
			http: { hub: { coalesceMs: 60_000 } },
		});
		dir = rig.dir!;
		store = rig.store;
		service = rig.service;
	});
	afterAll(() => rig.close());

	test("system search indexes only visible titles across live, global and archived conversations", async () => {
		const ts = Date.now();
		const rec = (id: string, type: string, fields: object) =>
			jsonl({ id, type, timestamp: new Date(ts).toISOString(), ...fields });
		const records =
			rec("checkpoint", "compaction", {
				shortSummary: "Orchard checkpoint PASSWORD=hiddenorchard",
				summary: "internaltail",
			}) +
			rec("job", "custom_message", {
				customType: "async-result",
				content:
					"Background job bg_orchard (unsafecommand) completed.\nprivateoutput",
			});
		const agent = addAgent("system-titles", records);
		const base = { role: "system", kind: "system", ts } as const;
		const events: TranscriptEvent[] = [
			...parse(records, newParseState()),
			{
				...base,
				id: "generic",
				subtype: "compacted",
				text: "Conversation compacted",
			},
			{
				...base,
				id: "interrupt",
				subtype: "interrupted",
				text: "privatediagnostic",
			},
			{
				...base,
				id: "task",
				subtype: "task",
				notice: {
					type: "task_notification",
					summary: "Orchard build finished",
				},
				text: "privatecommandresult",
			},
			{ ...base, id: "internal", subtype: "hidden", text: "internalhidden" },
			{
				...base,
				id: "failed",
				subtype: "task",
				notice: { type: "task_notification", status: "failed" },
				text: "privatestderr",
			},
			{ ...base, id: "gap", subtype: "compacted", text: "gap" },
			{ ...base, id: "raw", subtype: "task", text: "unstructuredcommand" },
			{ ...base, id: "shell", subtype: "shell", text: "privateshell" },
		];
		await service.messages.backfillAgent(agent.id);
		expect(
			service.messages.local("orchard", { agentId: agent.id }).hits,
		).toHaveLength(2);
		service.messages.tap(agent.id, events);
		const archived = "pi:closed-orchard";
		const archiveSearch = makeSearch(store, {
			registry: { find: () => undefined } as never,
			archivedId: async (id) => (id === archived ? archived : undefined),
			transcripts: {
				source: async () => ({
					kind: "file",
					path: "saved",
					identity: "id",
					revision: "one",
				}),
				page: async () => ({ available: true, events, cursor: null }),
			} as never,
		});
		for (const search of [
			(query: string) => service.messages.local(query),
			(query: string) => service.messages.scopedLocal(query, agent.id, 20),
			(query: string) => archiveSearch.scopedLocal(query, archived, 20),
		]) {
			for (const [query, ids] of [
				["orchard", ["checkpoint", "job", "task"]],
				["earlier messages were summarized", ["generic"]],
				["interrupted", ["interrupt"]],
				["task failed", ["failed"]],
			] as const) {
				const { hits } = await search(query);
				expect(hits.map((h) => h.eventId).sort()).toEqual([...ids]);
				expect(
					hits.every(
						(h) => h.role === "system" && !h.snippet.includes("hiddenorchard"),
					),
				).toBe(true);
			}
			for (const w of [
				"privatediagnostic",
				"internaltail",
				"unsafecommand",
				"privateoutput",
				"privatecommandresult",
				"internalhidden",
				"privatestderr",
				"unstructuredcommand",
				"privateshell",
				"hiddenorchard",
			])
				expect((await search(w)).hits).toHaveLength(0);
		}
	});

	test("backfill filters roles/age, preserves hit cursor past growth, resumes, handles shrinks & gaps", async () => {
		const bf = addAgent(
			"bf-1",
			piLine(
				"old1",
				"user",
				"ancient walrus request",
				Date.now() - RETENTION_MS - 864e5,
			) +
				piLine("u1", "user", "please fix the walrus parser") +
				jsonl({
					type: "message",
					id: "t1",
					timestamp: new Date().toISOString(),
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "thinking about zebras" },
							piTc("call-t1", "bash", { command: "grep -rn walrus src" }),
						],
					},
				}) +
				piLine("a1", "assistant", "Fixed the walrus parser; tests pass."),
		);
		await service.messages.backfillAgent(bf.id);
		expect(
			service.messages
				.local("walrus")
				.hits.map((h) => [h.eventId, h.role])
				.sort(),
		).toEqual([
			["a1#0", "agent"],
			["t1#1", "tool"],
			["u1", "user"],
		]);
		expect(service.messages.local("zebras").hits).toEqual([]);

		const curAgent = addAgent(
			"bf-cursor",
			piLine("needle", "user", "the quokka migration plan") +
				Array.from({ length: 450 }, (_, i) =>
					piLine(`m${i}`, "assistant", `filler ${i} about llamas`),
				).join(""),
		);
		await service.messages.backfillAgent(curAgent.id);
		appendFileSync(
			files.get("bf-cursor")!,
			piLine("later", "assistant", "more llamas"),
		);
		const [hit] = service.messages.local("quokka").hits;
		expect(hit?.eventId).toBe("needle");
		expect(hit?.cursor).not.toBeNull();
		expect(
			(await service.transcripts.page(curAgent.id, hit!.cursor)).events.some(
				(e) => e.id === "needle",
			),
		).toBe(true);

		const resAgent = addAgent(
			"bf-resume",
			piLine("r1", "user", "first okapi note"),
		);
		await service.messages.backfillAgent(resAgent.id);
		const originalPage = service.transcripts.page.bind(service.transcripts);
		let pageCalls = 0;
		service.transcripts.page = async (...args) => {
			pageCalls++;
			return originalPage(...args);
		};
		try {
			expect(await service.messages.backfillAgent(resAgent.id)).toBe(0);
			expect(pageCalls).toBe(0);
			appendFileSync(
				files.get("bf-resume")!,
				piLine("r2", "assistant", "second okapi note"),
			);
			await service.messages.backfillAgent(resAgent.id);
			expect(pageCalls).toBe(1);
		} finally {
			service.transcripts.page = originalPage;
		}
		expect(service.messages.local("okapi").hits).toHaveLength(2);
		expect(service.messages.index.state(resAgent.id)?.top).toBe(
			statSync(files.get("bf-resume")!).size,
		);
		writeFileSync(
			files.get("bf-resume")!,
			piLine("n1", "user", "a fresh okapi start"),
		);
		await service.messages.backfillAgent(resAgent.id);
		expect(service.messages.local("okapi").hits.map((h) => h.eventId)).toEqual([
			"n1",
		]);

		const unavail = addAgent(
			"bf-unavailable",
			Array.from({ length: 450 }, (_, i) =>
				piLine(`u${i}`, "assistant", `unreadable page note ${i} ibex`),
			).join(""),
		);
		let calls = 0;
		service.transcripts.page = async (...args) =>
			++calls === 2
				? { events: [], cursor: null, available: false }
				: originalPage(...args);
		try {
			await service.messages.backfillAgent(unavail.id);
		} finally {
			service.transcripts.page = originalPage;
		}
		expect(service.messages.index.state(unavail.id)).toBeNull();
		await service.messages.backfillAgent(unavail.id);
		expect(service.messages.index.count(unavail.id)).toBe(450);
		expect(service.messages.index.state(unavail.id)?.top).toBe(
			statSync(files.get("bf-unavailable")!).size,
		);
	});

	test("live tail redacts before storing; GET /search/messages ranks, caps, and scopes", async () => {
		const live = addAgent("live-1", piLine("l0", "user", "hello there"));
		const off = service.transcripts.subscribe(live.id, () => {});
		try {
			await service.transcripts.ready(live.id);
			appendFileSync(
				files.get("live-1")!,
				piLine("l1", "user", "deploy narwhal with token=abcdefghijklmnop1234"),
			);
			await until(() => service.messages.local("narwhal").hits.length > 0);
		} finally {
			off();
		}
		const [liveHit] = service.messages.local("narwhal").hits;
		expect(liveHit?.cursor).toBeNull();
		expect(liveHit?.snippet).toBe(`deploy narwhal with token=${REDACTED}`);
		const stored = store.db
			.prepare("SELECT text FROM search_docs WHERE event_id = 'l1'")
			.get() as { text: string };
		expect(stored.text).not.toContain("abcdefghijklmnop1234");
		await service.messages.backfillAgent(live.id);
		expect(service.messages.local("narwhal").hits[0]?.cursor).not.toBeNull();

		addAgent(
			"rank-1",
			piLine(
				"x1",
				"assistant",
				"pangolin cache warmed",
				Date.now() - 3 * 864e5,
			) + piLine("x2", "user", "warm the pangolin cache"),
		);
		const tapir = addAgent(
			"find-1",
			Array.from({ length: 12 }, (_, i) =>
				piLine(
					`f${i}`,
					"assistant",
					`step ${i} of the tapir rollout`,
					Date.now() - (12 - i) * 1000,
				),
			).join(""),
		);
		addAgent("find-2", piLine("g0", "user", "tapir elsewhere"));
		const mine = addAgent("own-1", piLine("o1", "user", "capybara mine"));
		addAgent("own-2", piLine("o2", "user", "capybara theirs"));
		await service.messages.backfill();

		const ranked = await get(
			`/search/messages?q=${encodeURIComponent("pangolin cache")}`,
		);
		expect(ranked.status).toBe(200);
		expect(ranked.body.hits.map((h) => h.eventId)).toEqual(["x2", "x1#0"]);
		expect(ranked.body.hits[0]!.role).toBe("user");
		expect(ranked.body.hits[0]!.marks.length).toBe(2);
		expect(ranked.body.agents.map((a) => a.id)).toEqual([
			ranked.body.hits[0]!.agentId,
		]);
		expect(ranked.body.partial).toBeUndefined();
		expect((await get("/search/messages?q=pa")).body.hits).toEqual([]);
		expect((await get(`/search/messages?q=${"a".repeat(201)}`)).status).toBe(
			400,
		);

		expect(
			(await get("/search/messages?q=tapir")).body.hits.filter(
				(h) => h.agentId === tapir.id,
			),
		).toHaveLength(5);
		const perAgent = await get(
			`/search/messages?q=tapir&agent=${encodeURIComponent(tapir.id)}`,
		);
		expect(perAgent.body.hits.map((h) => h.eventId)).toEqual(
			Array.from({ length: 12 }, (_, i) => `f${i}#0`),
		);
		expect(perAgent.body.agents.map((a) => a.id)).toEqual([tapir.id]);
		expect(
			(await get("/search/messages?q=tapir&agent=pi%3Anope")).body.hits,
		).toEqual([]);

		const asAgent = await service.messages.search("capybara", {
			kind: "agent",
			agentId: mine.id,
		} as never);
		expect(asAgent.hits.map((h) => h.agentId)).toEqual([mine.id]);
		const asOp = await service.messages.search("capybara", {
			kind: "human",
			login: OWNER,
			node: "phone",
		} as never);
		expect(asOp.hits).toHaveLength(2);
		expect(
			service.app.hello({ kind: "human", login: OWNER, node: "phone" } as never)
				.features,
		).toContain("search");
	});

	test("closed root Find & saved=1 are opt-in, redacted, bounded, and ACL-enforced", async () => {
		const selected = addAgent(
			"saved-find-selected",
			piLine("first", "user", "meridian old PASSWORD=fixture-secret") +
				piLine(
					"ancient",
					"user",
					"meridian obsolete",
					Date.now() - RETENTION_MS - 1000,
				) +
				piLine("last", "assistant", "meridian recent"),
		);
		const decoy = addAgent(
			"saved-find-decoy",
			piLine("other", "user", "meridian decoy"),
		);
		await archive(selected);
		await archive(decoy);
		const req = (agent: string, cursor?: string) =>
			get(
				`/search/messages?${new URLSearchParams({ q: "meridian", agent, limit: "1", ...(cursor && { cursor }) })}`,
			);
		const first = await req(selected.id);
		expect(first.status).toBe(200);
		expect(first.body.hits.map((x) => x.eventId)).toEqual(["last#0"]);
		expect(first.body.nextCursor).toBeTruthy();
		const next = await req(selected.id, first.body.nextCursor);
		expect(next.body.hits.map((x) => x.eventId)).toEqual(["first"]);
		expect(JSON.stringify(next.body)).not.toContain("fixture-secret");
		expect((await req(decoy.id, first.body.nextCursor)).status).toBe(400);
		expect((await req(decoy.id)).body.hits.map((x) => x.eventId)).toEqual([
			"other",
		]);
		expect(await service.messages.backfillAgent(selected.id)).toBe(0);
		expect(service.messages.index.find(q("meridian"))).toEqual([]);
		expect((await get("/search/messages?q=meridian")).body.hits).toEqual([]);

		const archived = addAgent(
			"saved-opt-in",
			piLine(
				"gone",
				"user",
				"axolotl archive PASSWORD=archived-fixture-secret",
				Date.now() - 2 * RETENTION_MS,
			),
		);
		await archive(archived);
		const active = addAgent(
			"live-opt-in",
			piLine("live", "user", "axolotl live"),
		);
		await service.messages.backfillAgent(active.id);
		expect(
			(await get("/search/messages?q=axolotl")).body.hits[0]?.eventId,
		).toBe("live");
		const saved = await get("/search/messages?q=axolotl&saved=1");
		expect(saved.status).toBe(200);
		expect(saved.body.agents.map((a) => [a.id, a.archived])).toEqual([
			[archived.id, true],
		]);
		expect(saved.body.hits.map((h) => h.eventId)).toEqual(["gone"]);
		expect(saved.body.hits[0]?.snippet).toContain(REDACTED);
		expect(JSON.stringify(saved.body)).not.toContain("archived-fixture-secret");
		const page = await rig.json(
			`/agents/${encodeURIComponent(archived.id)}/transcript?cursor=${encodeURIComponent(saved.body.hits[0]!.cursor!)}`,
		);
		expect(page.body).toMatchObject({ events: [{ id: "gone" }] });
		expect(
			(
				await get(
					`/search/messages?q=axolotl&saved=1&agent=${encodeURIComponent(active.id)}`,
				)
			).status,
		).toBe(400);
		await expect(
			service.messages.saved("axolotl", { kind: "agent", agentId: active.id }),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	test("saved search continues beyond its bounded range and binds the cursor to the query", async () => {
		for (let i = 0; i <= 35; i++) {
			const agent = addAgent(
				`archive-range-${i}`,
				piLine(
					`range-${i}`,
					"user",
					i === 0 ? "xylography original" : "other",
				) +
					(i === 0
						? Array.from({ length: 480 }, (_, j) =>
								piLine(`later-${j}`, "assistant", "later archive history"),
							).join("")
						: ""),
			);
			await archive(agent);
			service.store.db
				.prepare(
					"UPDATE session_history SET binding=json_set(binding,'$.lastSeen',?) WHERE id=?",
				)
				.run(i + 200_000_000_000_000, agent.id);
		}
		const hits: string[] = [];
		let cursor: string | undefined;
		let status: string | undefined;
		let attempts = 0;
		do {
			const params = new URLSearchParams({
				q: "xylography",
				saved: "1",
				...(cursor && { cursor }),
			});
			const result = await get(`/search/messages?${params}`);
			expect(result.status).toBe(200);
			hits.push(...result.body.hits.map((hit) => hit.agentId));
			cursor = result.body.nextCursor;
			status = result.body.savedCoverage?.[0]?.status;
			if (attempts++ === 0) {
				expect(status).toBe("more");
				expect(hits).toEqual([]);
				expect(
					(await get(`/search/messages?q=disparate&saved=1&cursor=${cursor}`))
						.status,
				).toBe(400);
			}
			expect(attempts).toBeLessThan(9);
		} while (cursor);
		expect(status).toBe("complete");
		expect(hits).toEqual(["pi:archive-range-0"]);
		expect(service.messages.index.find(q("xylography"))).toEqual([]);
	});
});

test("PULSAR_NO_SEARCH: nothing is indexed, searches find nothing, and the stored copy is deleted on start", async () => {
	await withTempDir("pulsar-search-off-", async (dir) => {
		const store = new Store(join(dir, "pulsar.db"));
		new MessageIndex(store.db).upsert([doc("k1", "kept before off")]);
		const file = join(dir, "off.jsonl");
		writeFileSync(file, piLine("o1", "user", "lemur notes"));
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			search: { off: true },
			transcripts: {
				pollMs: 20,
				resolve: () => ({ source: { kind: "file", path: file }, parse }),
			},
		});
		service.start();
		try {
			expect(service.messages.index.count()).toBe(0);
			expect(service.transcripts.tailer.tap).toBeNull();
			const human = { kind: "human", login: OWNER, node: "phone" } as never;
			expect(service.app.hello(human).features).not.toContain("search");
			const agent = service.registry.upsert({
				harness: "pi",
				sessionId: "off-1",
				pid: null,
				cwd: "/work/demo",
				project: "demo",
				branch: "main",
				tags: [],
				meta: {},
				registered: false,
			});
			expect(service.messages.local("lemur").hits).toEqual([]);
			expect(agent.id).toBeTruthy();
		} finally {
			service.stop();
			store.close();
		}
	});
});

describe("harness fixtures & docsFrom edge cases", () => {
	test.each([
		["claude", "claude/session.jsonl"],
		[
			"codex",
			"codex/rollout-2026-11-10T11-00-00-0000bbbb-1111-4222-8333-444455556666.jsonl",
		],
		[
			"pi",
			"pi/2026-11-10T12-00-00-000Z_0000dddd-1111-4222-8333-444455556666.jsonl",
		],
		[
			"omp",
			"omp/2026-11-10T13-00-00-000Z_0000eeee-1111-4222-8333-444455556666.jsonl",
		],
	] as const)(
		"%s: prompts & replies, no thinking/tool output",
		async (harness, rel) => {
			const support = (driverFor(harness) as HarnessDriver).transcript!;
			const text = readFileSync(
				join(import.meta.dir, "fixtures", "transcripts", rel),
				"utf8",
			);
			const events = support.parse(text, newParseState({ atStart: true }));
			const newest = events.reduce((m, e) => Math.max(m, e.ts || 0), 0);
			await withStore((store) => {
				const docs = makeSearch(store, { now: () => newest + 1000 }).docsFrom(
					"a",
					events,
					null,
				);
				const roles = new Set(docs.map((d) => d.role));
				expect(roles.has("user") && roles.has("agent")).toBe(true);
				const kept = new Set(docs.map((d) => d.eventId));
				for (const e of events)
					if (
						e.kind === "thinking" ||
						e.kind === "tool_result" ||
						(e.kind === "system" &&
							!["interrupted", "compacted"].includes(e.subtype ?? "") &&
							!["background_job", "task_notification"].includes(
								e.notice?.type ?? "",
							))
					)
						expect(kept.has(e.id)).toBe(false);
			});
		},
	);

	test("events without a usable time, subagent events and team notices", async () => {
		await withStore((store) => {
			const now = Date.now();
			const docs = makeSearch(store).docsFrom(
				"a",
				[
					{ id: "z", ts: 0, role: "user", kind: "text", text: "no time" },
					{
						id: "n",
						ts: Number.NaN,
						role: "user",
						kind: "text",
						text: "bad time",
					},
					{
						id: "s",
						ts: now,
						role: "assistant",
						kind: "text",
						text: "sub",
						sidechain: "x",
					},
					{
						id: "t",
						ts: now,
						role: "user",
						kind: "text",
						text: "teammate result",
						notice: { type: "message" },
					},
					{
						id: "k",
						ts: now,
						role: "user",
						kind: "text",
						text: `${"x ".repeat(3993)}ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
					},
				],
				null,
			);
			expect(docs.map((d) => [d.eventId, d.role])).toEqual([
				["t", "peer"],
				["k", "user"],
			]);
			expect(docs[1]!.text).not.toContain("ghp_");
		});
	});
});

test("federated search: older peer error/incomplete, off switch, scoped child cache & extra hit filter", async () => {
	const who = { kind: "human", login: OWNER, node: "phone" } as const;
	await withStore(async (store) => {
		const address = "m2/pi:x",
			agent = { id: address } as Agent;
		let reason = "unsupported";
		const search = makeSearch(store, {
			views: { row: (a: Agent) => ({ id: a.id }) } as never,
			registry: {
				find: (id: string) => (id === address ? agent : undefined),
				pool: {
					get: (id: string) => (id === address ? agent : undefined),
					searchAgentMessages: async () => {
						throw new RpcError(reason, "unknown action search.messages");
					},
				},
			} as never,
		});
		expect(
			(await search.search("walrus", who, { agent: address })).hits,
		).toEqual([]);
		reason = "unreachable";
		await expect(
			search.search("walrus", who, { agent: address }),
		).rejects.toThrow();

		let calls = 0;
		const savedDeps: SearchOpts = {
			registry: {
				find: () => undefined,
				pool: {
					get: () => undefined,
					machine: () => ({ name: "older home" }),
					searchAgentMessages: async () => {
						calls++;
						throw new RpcError("not_found", "no agent");
					},
				},
			} as never,
		};
		expect(
			await makeSearch(store, savedDeps).search("glacial", who, {
				agent: "remote/pi:closed",
			}),
		).toMatchObject({ partial: true, missing: ["older home"], hits: [] });
		expect(
			await makeSearch(store, { ...savedDeps, off: true }).search(
				"glacial",
				who,
				{ agent: "remote/pi:closed" },
			),
		).toMatchObject({ hits: [] });
		expect(calls).toBe(1);
	});

	await withStore(async (store) => {
		const child = "claude:root/sub:child",
			address = `node/${child}`,
			now = Date.now();
		let revision = "first",
			redactions = 0;
		const search = makeSearch(store, {
			now: () => now,
			redact: (text) => {
				redactions++;
				return redactSecrets(text);
			},
			transcripts: {
				source: async () => ({
					kind: "file",
					path: "fixture",
					size: 200,
					identity: "inode",
					revision,
				}),
				page: async () => ({
					available: true,
					cursor: null,
					events: [
						{
							id: revision,
							role: "user",
							kind: "text",
							ts: now,
							text: "continuation cached PASSWORD=onlyatest",
						},
					],
				}),
			} as never,
			registry: {
				find: () => undefined,
				pool: {
					get: () => undefined,
					machine: () => ({ name: "home" }),
					searchAgentMessages: async () => {
						const { hits } = await search.scopedLocal(
							"continuation",
							child,
							10,
						);
						const hit = hits[0]!;
						return {
							legacyRange: true,
							hits: [
								hit,
								{ ...hit, agentId: "claude:root/sub:sibling" },
								{ ...hit, agentId: `other/${child}` },
							],
						};
					},
				},
			} as never,
		});
		const first = await search.scopedLocal("continuation", child, 10);
		expect(first.hits[0]?.snippet).not.toContain("onlyatest");
		expect((await search.scopedLocal("cached", child, 10)).hits).toHaveLength(
			1,
		);
		expect(redactions).toBe(1);
		revision = "updated";
		expect(
			(await search.scopedLocal("cached", child, 10)).hits[0]?.eventId,
		).toBe(revision);
		expect(redactions).toBe(2);
		const result = await search.search("continuation", who, { agent: address });
		expect(result.hits.map((h) => h.agentId)).toEqual([address]);
		expect(result).toMatchObject({ partial: true, missing: ["home"] });
	});
});

test("poll search: deep checkpoint pagination, cyclic/oversized cursors, invalid continuation", async () => {
	await withStore(async (store) => {
		const search = makePollSearch(store, async (_id, cursor) => {
			const at = Number(cursor ?? 0);
			return {
				available: true,
				cursor: at < 8 ? String(at + 1) : null,
				events:
					at === 8
						? [
								{
									id: "old",
									ts: Date.now(),
									kind: "system",
									role: "system",
									subtype: "compacted",
									text: "Conversation compacted",
								},
							]
						: [],
			};
		});
		const first = await search.scopedLocal(
			"summarized",
			"antigravity:root",
			200,
		);
		expect(first.hits).toEqual([]);
		expect(first.nextCursor).toBeDefined();
		const second = await search.scopedLocal(
			"summarized",
			"antigravity:root",
			200,
			first.nextCursor,
		);
		expect(second.hits.map((h) => h.eventId)).toEqual(["old"]);
	});

	await withStore(async (store) => {
		const reads: (string | null)[] = [];
		let first = "A";
		const search = makePollSearch(store, async (_id, c) => {
			reads.push(c);
			return {
				available: true,
				events: [],
				cursor: c === null ? first : c === "B" ? "A" : "B",
			};
		});
		await search.backfillAgent("native:a");
		expect(reads.length).toBeLessThan(8);
		reads.length = 0;
		await search.backfillAgent("native:a");
		expect(reads).toEqual([null]);
		reads.length = 0;
		first = "x".repeat(10000);
		await search.backfillAgent("native:b");
		expect(reads).toEqual([null]);
	});

	await withStore(async (store) => {
		const reads: (string | null)[] = [];
		let cursor: string | null = "stale",
			eventId = "before";
		const search = makePollSearch(store, async (_id, c) => {
			reads.push(c);
			if (c === "stale")
				throw new RpcError("bad_cursor", "expired native cursor");
			return {
				available: true,
				cursor,
				events: [
					{
						id: eventId,
						ts: Date.now(),
						role: "assistant",
						kind: "text",
						text: "nativeaardvark",
					},
				],
			};
		});
		await search.backfillAgent("n1");
		await search.backfillAgent("n1");
		expect(reads).toEqual([null, "stale", null]);
		cursor = null;
		eventId = "after";
		await search.backfillAgent("n1");
		expect(search.local("nativeaardvark").hits.map((h) => h.eventId)).toEqual([
			"after",
		]);
	});
});

test.each(["fts5", "memory"] as const)(
	"global %s poll history resumes, fills moving head gaps and removes hidden edits",
	async (engine) => {
		await withTempDir(`poll-global-${engine}-`, async (dir) => {
			const path = join(dir, "search.db"),
				id = "native:root",
				now = Date.now();
			let store = new Store(path),
				top = 20,
				hidden = false;
			const reads: (string | null)[] = [];
			const make = () =>
				makePollSearch(
					store,
					async (_id, cursor) => {
						reads.push(cursor);
						const at = cursor === null ? top : Number(cursor),
							e: TranscriptEvent = {
								id: `id${at}`,
								ts: at === 0 ? now - RETENTION_MS - 1 : now,
								role: "assistant",
								kind: "text",
								text: `indexedquokka ${at}`,
							};
						if (at === 2) e.text = "GITHUB_TOKEN=secretsecretsecretsecret";
						if (at === 3) e.kind = "thinking";
						if (at === top && hidden) e.kind = "thinking";
						return {
							available: true,
							cursor: at === 0 ? null : String(at - 1),
							events: [e],
						};
					},
					{ engine },
				);
			try {
				let search = make();
				const run = async () => {
					reads.length = 0;
					await search.backfillAgent(id);
					expect(reads.length).toBeLessThanOrEqual(7);
					return [...reads];
				};
				expect(await run()).toEqual([null, "19", "18", "17", "16", "15", "14"]);
				store.close();
				store = new Store(path);
				search = make();
				top = 29;
				expect((await run())[1]).toBe("13");
				for (let i = 0; i < 8; i++) await run();
				expect(await run()).toEqual([null]);
				const hit = search.local("indexedquokka", {
					agentId: id,
					limit: 100,
				}).hits;
				expect(hit).toHaveLength(27);
				expect(hit.find((r) => r.eventId === "id1")?.cursor).toBe("1");
				expect(search.local("secretsecret").hits).toEqual([]);
				hidden = true;
				expect(await run()).toEqual([null]);
				expect(
					search
						.local("indexedquokka", { agentId: id, limit: 100 })
						.hits.some((h) => h.eventId === "id29"),
				).toBeFalse();
			} finally {
				store.close();
			}
		});
	},
);
