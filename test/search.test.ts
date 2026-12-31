import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { MessageSearchResponse } from "../src/http/wire.ts";
import {
	CANDIDATES,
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
import type { PulsarService } from "../src/service/index.ts";
import { MessageSearch, RETENTION_MS } from "../src/service/message-search.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { until, withTempDir } from "./helpers.ts";
import { createHttpRig, DEFAULT_OWNER as OWNER } from "./http-harness.ts";
import {
	jsonl,
	piEntry,
	piSession,
	piToolCall as piTc,
} from "./transcript-builders.ts";

const q = (text: string) => parseQuery(text) as Query,
	parse = (driverFor("pi") as HarnessDriver).transcript!.parse,
	piLine = (
		id: string,
		role: "user" | "assistant",
		text: string,
		ts = Date.now(),
	) =>
		jsonl(piEntry(role, text, { id, timestamp: new Date(ts).toISOString() })),
	doc = (eventId: string, text: string, extra: Partial<Doc> = {}): Doc => ({
		agentId: "pi:a",
		eventId,
		ts: Date.now(),
		role: "agent",
		from: null,
		text,
		cursor: null,
		...extra,
	}),
	withStore = <T>(
		fn: (store: Store) => T | Promise<T>,
		path = ":memory:",
	): Promise<T> => {
		const store = new Store(path);
		return Promise.resolve(fn(store)).finally(() => store.close());
	};

test("FTS5, query/snippet/score, redaction, engines & version bump", async () => {
	await withStore((s) =>
		expect([hasFts5(s.db), new MessageIndex(s.db).kind]).toEqual([
			true,
			"fts5",
		]),
	);
	expect([
		parseQuery("a b to"),
		parseQuery("Résumé")?.terms,
		ftsExpression(q('auth" OR NEAR(x) *')),
		ftsExpression(q("deploy fail")),
	]).toEqual([null, ["resume"], '"auth" "or" "near" "x"', '"deploy" "fail"*']);

	const s = snippet(
			q("deploy failed "),
			`${"lorem ipsum ".repeat(40)}the deploy failed on staging ${"dolor sit ".repeat(40)}`,
		),
		now = Date.now(),
		p = q("deploy staging "),
		inOrder = score(
			p,
			{ role: "agent", ts: now, text: "deploy staging now" },
			now,
		);
	expect([
		s.text.startsWith("…") && s.text.endsWith("…") && s.text.length <= 170,
		s.marks.map(([a, b]) => s.text.slice(a, b)),
	]).toEqual([true, ["deploy", "failed"]]);
	expect(inOrder).toBeGreaterThan(
		score(p, { role: "agent", ts: now, text: "staging, then deploy" }, now),
	);
	expect(
		score(p, { role: "user", ts: now, text: "deploy staging now" }, now),
	).toBeGreaterThan(inOrder);

	for (const [text, secret] of [
		["sk-ant-api03-abcdefghijklmnopqrstuvwx"],
		["PASSWORD=hunter2hunter2", "hunter2hunter2"],
		["postgres://admin:supersecret@db.local/app", "supersecret"],
		["redis://:correcthorse9@h:6379", "correcthorse9"],
		["PGPASSWORD=correcthorse9 psql", "correcthorse9"],
		["dbPassword: 'correcthorse9'", "correcthorse9"],
		["accessToken=abcdefgh12345678", "abcdefgh12345678"],
		['authToken: "abcdefgh12345678"', "abcdefgh12345678"],
		["openaiApiKey: abcdefgh12345678", "abcdefgh12345678"],
	] as [string, string?][]) {
		const out = redactSecrets(text);
		expect(out).toContain(REDACTED);
		if (secret) expect(out).not.toContain(secret);
	}
	for (const text of [
		"sk-learn is a library",
		"maxTokens: 12345678",
		"MAXTOKENS=12345678",
		"maxTokenCount: 12345678",
		"OLDPWD=/Users/ada/project",
		"http://localhost:8080/a@b",
	])
		expect(redactSecrets(text)).toBe(text);

	for (const engine of ["fts5", "memory"] as const) {
		await withStore(async (store) => {
			const idx = new MessageIndex(store.db, { engine });
			idx.upsert([
				doc("e1", "Fixed authentication"),
				doc("e3", "Café résumé"),
				doc("e4", "authentic", { agentId: "pi:b" }),
			]);
			expect([
				idx
					.find(q("authent"))
					.map((d) => d.eventId)
					.sort(),
				idx.find(q("resume cafe")).map((d) => d.eventId),
				idx.find(q("authent"), { agentId: "pi:b" }).map((d) => d.eventId),
			]).toEqual([["e1", "e4"], ["e3"], ["e4"]]);
			const ts = Date.now();
			idx.upsert([doc("g1", "partial", { ts, cursor: "4096" })]);
			// A poll source replaces its cursor; a file that only grew keeps it.
			idx.upsert([doc("g1", "partial", { ts, cursor: "8192" })]);
			expect(idx.find(q("partial"))[0]?.cursor).toBe("8192");
			idx.upsert([doc("g1", "partial", { ts, cursor: "9000" })], {
				keepCursor: true,
			});
			expect(idx.find(q("partial"))[0]?.cursor).toBe("8192");
			idx.upsert([doc("g1", "partial", { cursor: "4096" })]);
			idx.upsert([doc("g1", "reply kubernetes")]);
			expect(idx.find(q("kubernetes"))[0]?.cursor).toBe("4096");
			idx.upsert([doc("p1", "old", { ts: 1000 }), doc("p2", "new")]);
			expect(await idx.prune(10_000)).toBe(1);
			await idx.forgetAgent("pi:b");
			expect(idx.count("pi:b")).toBe(0);
		});
	}

	await withTempDir("pulsar-search-pers-", async (dir) => {
		const verPath = join(dir, "ver.db");
		await withStore((st) => {
			new MessageIndex(st.db).upsert([doc("v1", "old")]);
			st.db.exec(
				"UPDATE meta SET value = '2' WHERE key = 'search_index_version'",
			);
		}, verPath);
		await withStore((st) => {
			const idx = new MessageIndex(st.db),
				ver = (
					st.db
						.prepare(
							"SELECT value FROM meta WHERE key = 'search_index_version'",
						)
						.get() as { value: string }
				).value;
			expect([idx.count(), ver]).toEqual([0, String(INDEX_VERSION)]);
		}, verPath);
	});
});

test("FTS5 finds words that folding changes, also in an index built before the fix", async () => {
	const texts = ["открой файл", "검색 결과", "κείμενο εδώ", "ещё résumé"],
		terms = ["файл", "검색", "κείμενο", "ещё", "résumé"],
		hits = (idx: MessageIndex) =>
			terms.map((t) => idx.find(q(t)).map((d) => d.eventId));
	await withStore(async (store) => {
		const idx = new MessageIndex(store.db, { engine: "fts5" });
		idx.upsert(texts.map((t, i) => doc(`e${i}`, t)));
		expect(hits(idx)).toEqual([["e0"], ["e1"], ["e2"], ["e3"], ["e3"]]);
		expect(idx.find(q("открой файл")).map((d) => d.eventId)).toEqual(["e0"]);
		idx.upsert([doc("e0", "закрой окно")]);
		idx.removeEvents("pi:a", ["e1"]);
		expect(await idx.prune(1)).toBe(0);
		expect([...hits(idx), idx.find(q("окно")).length]).toEqual([
			[],
			[],
			["e2"],
			["e3"],
			["e3"],
			1,
		]);
		expect(() =>
			store.db.exec(
				"INSERT INTO search_fts (search_fts) VALUES ('integrity-check')",
			),
		).not.toThrow();
	});

	await withStore((store) => {
		store.db.exec(
			"CREATE VIRTUAL TABLE search_fts USING fts5(text, agent_id, content='search_docs', content_rowid='id', tokenize='unicode61 remove_diacritics 2')",
		);
		const add = store.db.prepare(
			"INSERT INTO search_docs (agent_id, event_id, ts, role, sender, text, cursor) VALUES ('pi:a', ?, ?, 'agent', NULL, ?, NULL)",
		);
		texts.forEach((t, i) => {
			add.run(`e${i}`, Date.now(), t);
		});
		store.db.exec("INSERT INTO search_fts (search_fts) VALUES ('rebuild')");
		store.db
			.prepare(
				"INSERT OR REPLACE INTO meta (key, value) VALUES ('search_index_version', ?)",
			)
			.run(String(INDEX_VERSION));
		const idx = new MessageIndex(store.db, { engine: "fts5" });
		expect([idx.kind, idx.count(), hits(idx)]).toEqual([
			"fts5",
			texts.length,
			[["e0"], ["e1"], ["e2"], ["e3"], ["e3"]],
		]);
		new MessageIndex(store.db, { engine: "memory" }).upsert([
			doc("m1", "новый файл"),
		]);
		expect(
			new MessageIndex(store.db, { engine: "fts5" })
				.find(q("файл"))
				.map((d) => d.eventId)
				.sort(),
		).toEqual(["e0", "m1"]);
	});
});

describe("message search service", () => {
	let rig: Awaited<ReturnType<typeof createHttpRig>>,
		dir: string,
		store: Store,
		service: PulsarService;
	const files = new Map<string, string>(),
		addAgent = (sessionId: string, body: string): Agent => {
			const file = join(dir, `${sessionId}.jsonl`);
			writeFileSync(
				file,
				`${jsonl(piSession(sessionId, { cwd: "/work/demo" }))}${body}`,
			);
			files.set(sessionId, file);
			return rig.seedAgent({ sessionId });
		},
		get = (path: string) => rig.json<MessageSearchResponse>(path);

	beforeAll(async () => {
		rig = await createHttpRig({
			prefix: "search-svc",
			tempDir: true,
			service: {
				search: { backfillMs: 3600_000 },
				transcripts: {
					pollMs: 20,
					resolve: (a) =>
						a.sessionId && files.get(a.sessionId)
							? {
									source: { kind: "file", path: files.get(a.sessionId)! },
									parse,
								}
							: null,
				},
			},
			http: { hub: { coalesceMs: 60_000 } },
		});
		dir = rig.dir!;
		store = rig.store;
		service = rig.service;
	});
	afterAll(() => rig.close());

	test("messages of departed agents do not use the candidate rows", async () => {
		const live = addAgent(
			"crowd-live",
			piLine("c0", "user", "quokka live", Date.now() - 864e5),
		);
		await service.messages.backfillAgent(live.id);
		const index = new MessageIndex(store.db);
		index.upsert(
			Array.from({ length: CANDIDATES + 1 }, (_, i) =>
				doc(`g${i}`, "quokka departed", { agentId: "pi:departed" }),
			),
		);
		expect(service.messages.local("quokka").hits.map((h) => h.agentId)).toEqual(
			[live.id],
		);
		// The old messages stay, because the session can resume.
		expect(index.find(q("quokka"), { agentId: "pi:departed" })).toHaveLength(
			CANDIDATES,
		);
	});

	test("backfill, live redaction, HTTP ranking/ACL & saved=1", async () => {
		const bf = addAgent(
			"bf-1",
			piLine(
				"old1",
				"user",
				"ancient walrus",
				Date.now() - RETENTION_MS - 864e5,
			) +
				piLine("u1", "user", "fix walrus parser") +
				jsonl({
					type: "message",
					id: "t1",
					timestamp: new Date().toISOString(),
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "zebras" },
							piTc("c1", "bash", { command: "grep walrus src" }),
						],
					},
				}) +
				piLine("a1", "assistant", "Fixed walrus parser."),
		);
		await service.messages.backfillAgent(bf.id);
		expect([
			service.messages
				.local("walrus")
				.hits.map((h) => [h.eventId, h.role])
				.sort(),
			service.messages.local("zebras").hits,
		]).toEqual([
			[
				["a1#0", "agent"],
				["t1#1", "tool"],
				["u1", "user"],
			],
			[],
		]);

		const live = addAgent("live-1", piLine("l0", "user", "hello")),
			off = service.transcripts.subscribe(live.id, () => {});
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
		expect(service.messages.local("narwhal").hits[0]).toMatchObject({
			cursor: null,
			snippet: `deploy narwhal with token=${REDACTED}`,
		});
		expect(
			(
				store.db
					.prepare("SELECT text FROM search_docs WHERE event_id='l1'")
					.get() as { text: string }
			).text,
		).not.toContain("abcdefghijklmnop1234");

		addAgent(
			"rank-1",
			piLine("x1", "assistant", "pangolin cache", Date.now() - 3 * 864e5) +
				piLine("x2", "user", "warm pangolin cache"),
		);
		const mine = addAgent("own-1", piLine("o1", "user", "capybara mine"));
		addAgent("own-2", piLine("o2", "user", "capybara theirs"));
		await service.messages.backfill();
		const ranked = await get(
			`/search/messages?q=${encodeURIComponent("pangolin cache")}`,
		);
		expect([
			ranked.status,
			ranked.body.hits.map((h) => h.eventId),
			ranked.body.hits[0]!.role,
			(await get("/search/messages?q=pa")).body.hits,
			(await get(`/search/messages?q=${"a".repeat(201)}`)).status,
			(
				await service.messages.search("capybara", {
					kind: "agent",
					agentId: mine.id,
				} as never)
			).hits.map((h) => h.agentId),
		]).toEqual([200, ["x2", "x1#0"], "user", [], 400, [mine.id]]);

		const archived = addAgent(
			"saved-opt-in",
			piLine(
				"gone",
				"user",
				"axolotl archive PASSWORD=archived-secret",
				Date.now() - 2 * RETENTION_MS,
			),
		);
		await get(`/agents/${encodeURIComponent(archived.id)}`);
		service.registry.delete(archived.id);
		const active = addAgent(
			"live-opt-in",
			piLine("live", "user", "axolotl live"),
		);
		await service.messages.backfillAgent(active.id);
		const saved = await get("/search/messages?q=axolotl&saved=1");
		expect([
			(await get("/search/messages?q=axolotl")).body.hits[0]?.eventId,
			saved.status,
			saved.body.hits.map((h) => h.eventId),
			saved.body.agents[0]!.archived,
			saved.body.hits[0]?.snippet.includes(REDACTED),
			JSON.stringify(saved.body).includes("archived-secret"),
		]).toEqual(["live", 200, ["gone"], true, true, false]);
		await expect(
			service.messages.saved("axolotl", { kind: "agent", agentId: active.id }),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	test("a grown transcript rewrites only new documents; a rewritten one refreshes them", async () => {
		const row = (id: string, text = `ocelot ${id}`) => piLine(id, "user", text);
		const agent = addAgent("grow-1", row("g1") + row("g2"));
		const file = files.get("grow-1")!;
		const cursors = () =>
			Object.fromEntries(
				(
					store.db
						.prepare(
							"SELECT event_id, cursor FROM search_docs WHERE agent_id = ?",
						)
						.all(agent.id) as { event_id: string; cursor: string }[]
				).map((r) => [r.event_id, r.cursor]),
			);
		const size = () => String(readFileSync(file).length);
		const pass = () => service.messages.backfillAgent(agent.id);
		// Each stored cursor must open a page that holds its document.
		const reachable = async () => {
			for (const [id, cursor] of Object.entries(cursors())) {
				const page = await service.transcripts.page(agent.id, cursor);
				expect(page.available && page.events.map((e) => e.id)).toContain(id);
			}
		};

		await pass();
		const first = size();
		appendFileSync(file, row("g3"));
		await pass();
		expect(cursors()).toEqual({ g1: first, g2: first, g3: size() });
		await reachable();

		// Same path and a larger size, but the text moved.
		writeFileSync(
			file,
			row("g0", "x".repeat(2000)) + row("g1") + row("g2") + row("g3"),
		);
		await pass();
		const moved = size();
		expect(cursors()).toEqual({ g0: moved, g1: moved, g2: moved, g3: moved });
		await reachable();

		writeFileSync(
			`${file}.new`,
			row("n0", "y".repeat(5000)) + row("g1", "ocelot edited") + row("g3"),
		);
		renameSync(`${file}.new`, file);
		await pass();
		expect(cursors()).toMatchObject({ n0: size(), g1: size(), g3: size() });
		expect(
			service.messages.local("ocelot edited").hits.map((h) => h.eventId),
		).toEqual(["g1"]);

		writeFileSync(file, row("g3"));
		await pass();
		expect(cursors()).toEqual({ g3: size() });
		await reachable();
	});
});

test("federated child cache invalidates on revision & keeps redaction", async () => {
	await withStore(async (store) => {
		const child = "claude:root/sub:child",
			address = `node/${child}`,
			who = { kind: "human", login: OWNER, node: "phone" } as const;
		let revision = "first",
			redactions = 0;
		const search = new MessageSearch({
			store,
			views: null as never,
			redact: (text: string) => {
				redactions++;
				return redactSecrets(text);
			},
			transcripts: {
				source: async () => ({
					kind: "file",
					path: "f",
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
							ts: Date.now(),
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
					searchAgentMessages: async () => ({
						legacyRange: true,
						hits: (await search.scopedLocal("continuation", child, 10)).hits,
					}),
				},
			} as never,
		});
		expect([
			(
				await search.scopedLocal("continuation", child, 10)
			).hits[0]?.snippet.includes("onlyatest"),
			(await search.scopedLocal("cached", child, 10)).hits.length,
			redactions,
		]).toEqual([false, 1, 1]);
		revision = "updated";
		const res = await search.search("continuation", who, { agent: address });
		expect([
			(await search.scopedLocal("cached", child, 10)).hits[0]?.eventId,
			redactions,
			res.hits.map((h) => h.agentId),
			res.missing,
		]).toEqual(["updated", 2, [address], ["home"]]);
	});
});
