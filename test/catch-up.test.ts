import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Principal } from "../src/service/caller.ts";
import { CatchUp } from "../src/service/catch-up.ts";
import type { Transcripts } from "../src/service/transcripts.ts";
import { Store } from "../src/store.ts";
import type { TranscriptEvent } from "../src/transcripts/types.ts";
import type { Agent } from "../src/types.ts";
import { agentRecord } from "./subagent-fixtures.ts";

const user: Principal = { kind: "human", login: "me@x", node: "phone" },
	MINUTE = 60_000,
	ID = "claude:one",
	turn = (key: string, at: number): TranscriptEvent[] => [
		{ id: `${key}-prompt`, ts: at, role: "user", kind: "text", text: "Go" },
		{
			id: `${key}-answer`,
			ts: at + 1,
			role: "assistant",
			kind: "text",
			text: `${key} result`,
		},
	];

describe("CatchUp rescans", () => {
	let store: Store, feed: CatchUp;
	let now: number, revision: number, reads: number;
	let kind: "file" | "poll" | "none";
	let pages: TranscriptEvent[][];
	let onPage: (() => void) | undefined;
	const source = {
		// Page 0 is the newest; the cursor is the index of the next older page.
		page: async (_id: string, cursor?: string | null) => {
			reads++;
			onPage?.();
			const n = Number(cursor ?? 0);
			return {
				available: true,
				events: pages[n] ?? [],
				cursor: n + 1 < pages.length ? String(n + 1) : null,
			};
		},
		source: async () =>
			kind === "none"
				? null
				: kind === "poll"
					? { kind }
					: {
							kind,
							mtimeMs: revision,
							path: "/one.jsonl",
							size: revision,
							identity: "1:1",
							revision: String(revision),
						},
	} as unknown as Transcripts;
	const agent = (status: Agent["status"]) =>
		agentRecord({ id: ID, sessionId: "one", harness: "claude", status });
	const write = (...next: TranscriptEvent[][]) => {
		pages = next;
		revision++;
	};
	const pass = async (agents: Agent[] = [], after = MINUTE + 1000) => {
		now += after;
		reads = 0;
		await feed.seed(agents, source, user);
		return reads;
	};
	const latest = () => {
		const id = String(
			store.one("SELECT agent FROM catch_up_turn LIMIT 1")?.agent,
		);
		return store
			.all(
				"SELECT json_extract(value, '$.event') AS event FROM catch_up_turn WHERE agent=? ORDER BY at",
				id,
			)
			.at(-1)?.event;
	};

	beforeEach(() => {
		store = new Store(":memory:");
		now = 10 * MINUTE;
		revision = 1;
		kind = "file";
		onPage = undefined;
		pages = [turn("first", 10)];
		feed = new CatchUp(store, () => now);
	});
	afterEach(() => store.close());

	test("a last turn that arrives as the agent exits is found", async () => {
		await pass([agent("idle")]);
		// The busy scan leaves out the newest turn. The agent then exits and
		// writes nothing more, so only the scan of the gone agent can find it.
		write([...turn("first", 10), ...turn("last", 20)]);
		await pass([agent("busy")]);
		expect(latest()).toBe("first-answer");
		await pass();
		expect(latest()).toBe("last-answer");

		// The final write can also land after a scan of the gone agent.
		write([...turn("first", 10), ...turn("last", 20), ...turn("late", 30)]);
		await pass();
		expect(latest()).toBe("late-answer");
	});

	test("a write during the scan of a gone agent is found", async () => {
		await pass([agent("idle")]);
		write([...turn("first", 10), ...turn("last", 20)]);
		onPage = () => {
			onPage = undefined;
			const read = pages;
			write([...read[0]!, ...turn("late", 30)]);
			const written = pages;
			pages = read;
			queueMicrotask(() => {
				pages = written;
			});
		};
		await pass();
		await pass();
		expect(latest()).toBe("late-answer");
	});

	test("a scan that began while the agent was busy does not settle it", async () => {
		await pass([agent("idle")]);
		const filler = (n: number): TranscriptEvent[] => [
			{ id: `f${n}`, ts: 15, role: "assistant", kind: "text", text: "..." },
		];
		// More than one call is necessary, so the agent exits between them.
		write(turn("last", 20), filler(1), filler(2), filler(3), turn("first", 10));
		await pass([agent("busy")]);
		await pass();
		await pass();
		await pass();
		expect(latest()).toBe("last-answer");
	});

	test("a failed busy scan does not hide the last turn", async () => {
		await pass([agent("idle")]);
		write([...turn("first", 10), ...turn("last", 20)]);
		onPage = () => {
			throw new Error("read failed");
		};
		await pass([agent("busy")]);
		onPage = undefined;
		await pass();
		await pass();
		expect(latest()).toBe("last-answer");
	});

	test("a resumed session is scanned again", async () => {
		for (kind of ["file", "poll"] as const) {
			await pass([agent("idle")]);
			await pass();
			await pass();
			write([...pages[0]!, ...turn(`${kind}-again`, now)]);
			await pass([agent("busy")]);
			await pass();
			expect(latest()).toBe(`${kind}-again-answer`);
		}
	});

	test("a poll session that ran between two passes is scanned again", async () => {
		kind = "poll";
		await pass([agent("idle")]);
		await pass();
		write([...turn("first", 10), ...turn("missed", 20), ...turn("live", 30)]);
		feed.record(agent("idle"), 31, {
			text: "live result",
			event: "live-answer",
			turnId: "live-prompt",
			resultAt: 31,
		});
		await pass();
		expect(
			store.one(
				"SELECT 1 FROM catch_up_turn WHERE json_extract(value, '$.event')='missed-answer'",
			),
		).toEqual({ 1: 1 });
	});

	test("an unchanged finished conversation is not read again", async () => {
		await pass([agent("idle")]);
		expect(await pass()).toBe(1);
		expect(await pass()).toBe(0);
		expect(await pass()).toBe(0);
		// A live agent is always read, and so is its first pass after the exit.
		expect(await pass([agent("idle")])).toBe(1);
		expect(await pass()).toBe(1);
		expect(await pass()).toBe(0);

		// Each process reads once, because a scan can have stopped part way.
		feed = new CatchUp(store, () => now);
		expect(await pass()).toBe(1);
		expect(await pass()).toBe(0);

		kind = "poll";
		write(pages[0]!);
		expect(await pass()).toBe(1);
		expect(await pass()).toBe(0);
		expect(await pass([], 20 * MINUTE)).toBe(0);
		expect(await pass([], 10 * MINUTE)).toBe(1);

		// With no source to compare, the conversation stays due.
		kind = "none";
		expect(await pass([], 31 * MINUTE)).toBe(1);
		expect(await pass()).toBe(1);
	});

	test("an unfinished or failed scan of a gone agent stays due", async () => {
		await pass([agent("idle")]);
		onPage = () => {
			throw new Error("read failed");
		};
		await pass();
		expect(await pass()).toBe(1);
		onPage = undefined;
		const filler = (n: number): TranscriptEvent[] => [
			{ id: `f${n}`, ts: 15, role: "assistant", kind: "text", text: "..." },
		];
		write(turn("last", 20), filler(1), filler(2), filler(3), turn("first", 10));
		expect(await pass()).toBe(3);
		// "more" is due at once, without the refresh interval.
		expect(await pass([], 0)).toBe(2);
		expect(latest()).toBe("last-answer");
		expect(await pass()).toBe(0);
	});
});

describe("CatchUp read and unread", () => {
	let store: Store, feed: CatchUp;
	const ME = "me@x";
	const one = agentRecord({
		id: ID,
		sessionId: "one",
		harness: "claude",
		status: "idle",
	});
	const add = (at: number) =>
		feed.record(one, at, {
			text: `result ${at}`,
			event: `e${at}`,
			turnId: `p${at}`,
			resultAt: at,
		});
	const shown = (login = ME) => feed.list(login).map((i) => [i.id, i.at]);

	beforeEach(() => {
		store = new Store(":memory:");
		feed = new CatchUp(store);
		add(10);
		add(20);
	});
	afterEach(() => store.close());

	test("unread shows the same turn again when nothing was read before", () => {
		expect(shown()).toEqual([[ID, 20]]);
		expect(feed.read(ME, ID, 20)).toBeNull();
		expect(shown()).toEqual([]);
		// A newer turn must not replace the one that comes back.
		add(30);
		expect(feed.unread(ME, [{ id: ID, at: 20, prev: null }])).toBe(1);
		expect(shown()).toEqual([[ID, 20]]);
		expect(feed.read(ME, ID, 20)).toBeNull();
		expect(shown()).toEqual([[ID, 30]]);
	});

	test("unread puts an earlier read position back", () => {
		expect(feed.read(ME, ID, 10)).toBeNull();
		expect(shown()).toEqual([[ID, 20]]);
		expect(feed.read(ME, ID, 20)).toBe(10);
		expect(feed.unread(ME, [{ id: ID, at: 20, prev: 10 }])).toBe(1);
		expect(shown()).toEqual([[ID, 20]]);
		expect(feed.read(ME, ID, 20)).toBe(10);
	});

	test("unread skips an item that was read again later, a bad position and other people", () => {
		feed.read(ME, ID, 10);
		feed.read(ME, ID, 20);
		// The position is 20 now: an undo of the read at 10 is too late.
		expect(feed.unread(ME, [{ id: ID, at: 10, prev: null }])).toBe(0);
		expect(feed.unread(ME, [{ id: ID, at: 20, prev: 20 }])).toBe(0);
		expect(feed.unread(ME, [{ id: ID, at: 20, prev: 25 }])).toBe(0);
		expect(feed.unread("other@x", [{ id: ID, at: 20, prev: null }])).toBe(0);
		expect(feed.unread(ME, [{ id: "claude:none", at: 20, prev: null }])).toBe(
			0,
		);
		expect(shown()).toEqual([]);
		expect(shown("other@x")).toEqual([[ID, 20]]);
	});

	test("a read of all leaves no later turn of the agent unread, and undo shows the same turn", () => {
		feed.read(ME, ID, 10);
		add(30);
		add(40);
		// One turn of an agent shows at a time: the oldest unread one.
		expect(shown()).toEqual([[ID, 20]]);
		expect(feed.readTo(ME, ID, 20, true)).toEqual({ prev: 10, at: 40 });
		expect(shown()).toEqual([]);
		expect(shown("other@x")).toEqual([[ID, 40]]);
		expect(feed.unread(ME, [{ id: ID, at: 40, prev: 10, shown: 20 }])).toBe(1);
		expect(shown()).toEqual([[ID, 20]]);
		// A read of one turn still stops there.
		expect(feed.readTo(ME, ID, 20)).toEqual({ prev: 10, at: 20 });
		expect(shown()).toEqual([[ID, 30]]);
		// A turn that does not exist reads nothing.
		expect(feed.readTo(ME, ID, 35, true)).toEqual({ prev: 20, at: 35 });
		expect(shown()).toEqual([[ID, 30]]);
	});

	test("unread restores a batch in one call", () => {
		const two = agentRecord({
			id: "claude:two",
			sessionId: "two",
			harness: "claude",
			status: "idle",
		});
		feed.record(two, 15, {
			text: "two",
			event: "t15",
			turnId: "tp15",
			resultAt: 15,
		});
		const items = feed.list(ME);
		const undo = items.map((i) => ({
			id: i.id,
			at: i.at,
			prev: feed.read(ME, i.id, i.at),
		}));
		expect(shown()).toEqual([]);
		expect(feed.unread(ME, undo)).toBe(2);
		expect(shown()).toEqual([
			[ID, 20],
			["claude:two", 15],
		]);
	});
});
