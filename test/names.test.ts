import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSessionName } from "../src/extension.ts";
import { LocalFeed } from "../src/federation/local.ts";
import { CodexNameIndex, codexNames } from "../src/harnesses/codex-names.ts";
import {
	harnessNameOf,
	nameFromHarness,
	pulsarNameFor,
} from "../src/harnesses/names.ts";
import { OPS } from "../src/service/authorize.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { FORMER_NAME_MS, type UpsertInput } from "../src/service/registry.ts";
import { Store } from "../src/store.ts";
import type { Agent } from "../src/types.ts";
import { registration } from "./helpers.ts";

const dirs: string[] = [];
const tempDir = () => {
	const d = mkdtempSync(join(tmpdir(), "pulsar-names-"));
	dirs.push(d);
	return d;
};

function withService(
	fn: (ctx: {
		svc: PulsarService;
		store: Store;
		reg: PulsarService["registry"];
	}) => void,
	store = new Store(":memory:"),
) {
	const svc = new PulsarService({ store, scan: false, machine: "t" });
	try {
		fn({ svc, store, reg: svc.registry });
	} finally {
		svc.stop();
		store.close();
	}
}

const input = (over: Partial<UpsertInput> = {}): UpsertInput => ({
	harness: "omp",
	sessionId: "s1",
	pid: null,
	cwd: "/x/bug-bounties",
	project: "bug-bounties",
	branch: "main",
	tags: [],
	meta: {},
	registered: true,
	...over,
});

afterEach(() => {
	setSystemTime();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("nameFromHarness, pulsarNameFor & harnessNameOf", () => {
	for (const [raw, source, want] of [
		[
			"🐝 SWARM: Swarm-review first program",
			"auto",
			"swarm-review-first-program",
		],
		[
			"Investigate the flaky federation test and the outbox retry path",
			"auto",
			"investigate-the-flaky-federation-test",
		],
		["API: gateway", "user", "api-gateway"],
	] as const)
		expect(nameFromHarness(raw, source)).toBe(want);

	const long = "a-very-long-claude-session-name-that-runs-past-forty";
	expect([
		pulsarNameFor({ claudeName: long }),
		pulsarNameFor({ claudeName: "My Agent" }),
		pulsarNameFor({ claudeName: "日本" }),
		nameFromHarness("New session - 2026-11-18T10:00:00.000Z"),
		nameFromHarness("🐝🐝"),
		harnessNameOf({
			claudeName: "a",
			harnessName: "b",
			harnessNameSource: "auto",
		}),
		harnessNameOf({}),
	]).toEqual([
		long,
		"my-agent",
		"日本",
		null,
		null,
		{ raw: "b", source: "auto" },
		null,
	]);
});

describe("registry naming", () => {
	test("default, rename, former-name expiry, override & collisions across restart", () => {
		withService(({ svc, reg }) => {
			const me = reg.upsert(input({ harness: "claude", sessionId: "sender" }));
			const a = reg.upsert(input());
			expect(a.name).toBe("omp@bug-bounties");
			const updates: string[] = [];
			svc.events.on("agent", (e) => {
				if (e.action === "update" && e.agent.id === a.id)
					updates.push(e.agent.name);
			});
			reg.applyHarnessName(a, "Audit target selection", "auto");
			reg.applyHarnessName(a, "Audit target selection", "auto");
			expect([a.name, updates]).toEqual([
				"audit-target-selection",
				["audit-target-selection"],
			]);
			for (const q of ["omp@bug-bounties", "audit-target-selection", a.id])
				expect(reg.resolveTargets(q, me).map((t) => t.id)).toEqual([a.id]);

			const b = reg.upsert(
				input({ sessionId: "s2", name: "omp@bug-bounties" }),
			);
			expect(
				reg.resolveTargets("omp@bug-bounties", me).map((t) => t.id),
			).toEqual([b.id]);
			reg.markGone(b);
			setSystemTime(new Date(Date.now() + FORMER_NAME_MS + 1000));
			expect(reg.resolveTargets("omp@bug-bounties", me)).toEqual([]);

			const p1 = reg.upsert(
				input({ sessionId: "p1", cwd: "/p", project: "p" }),
			);
			expect(
				reg.upsert(input({ sessionId: "p2", cwd: "/p", project: "p" })).name,
			).toBe("omp@p-2");
			reg.applyHarnessName(p1, "Renamed", "user");
			reg.applyHarnessName(p1, "", "user");
			expect(p1.name).toBe("omp@p");
			reg.setIdentity(p1, { name: "mine" });
			reg.applyHarnessName(p1, "Again", "user");
			expect(p1.name).toBe("mine");
		});

		const path = join(tempDir(), "names.db");
		const first = input({
			harness: "codex",
			sessionId: "one",
			cwd: "/one",
			meta: { harnessName: "Same title" },
		});
		const second = input({
			harness: "omp",
			sessionId: "two",
			cwd: "/two",
			meta: { harnessName: "Same title" },
		});
		withService(({ reg }) => {
			expect([reg.upsert(first).name, reg.upsert(second).name]).toEqual([
				"same-title",
				"same-title-2",
			]);
		}, new Store(path));
		withService(({ reg }) => {
			const src = reg.upsert(input({ harness: "claude", sessionId: "sender" }));
			reg.upsert({ ...second, meta: {} });
			const b = reg.upsert(second);
			expect([
				b.name,
				reg.resolvePool("same-title", src),
				reg.upsert({ ...second, sessionId: "three" }).name,
			]).toEqual(["same-title-2", [], "same-title-3"]);
			reg.markGone(reg.upsert(first));
			reg.applyHarnessName(b, "Other title", "user");
			expect(reg.upsert({ ...first, sessionId: "replacement" }).name).toBe(
				"same-title",
			);
		}, new Store(path));
	});

	test("federation delta, codex move & pinned persistence", () => {
		const pinPath = join(tempDir(), "p.db");
		withService(({ svc, reg, store }) => {
			expect(OPS).toContain("harness_name");
			const feed = new LocalFeed(svc);
			const f = reg.upsert(input({ sessionId: "fed" }));
			feed.tick();
			reg.applyHarnessName(f, "Fed name", "user");
			expect(feed.tick()?.upserts.map((u) => [u.id, u.name])).toEqual([
				[f.id, "fed-name"],
			]);

			const caller: Caller = {
				principal: { kind: "terminal" },
				closed: new AbortController().signal,
				emit: () => {},
			};
			svc.attach(caller);
			svc.setRole(caller, "mcp");
			const codex = { harness: "codex", role: "mcp" as const };
			const moved = svc.registerAgent(
				caller,
				registration({ ...codex, sessionId: "t-1", pid: process.pid }),
			);
			reg.setIdentity(moved, { name: "picked" });
			const again = svc.registerAgent(
				caller,
				registration({ ...codex, sessionId: "t-2", pid: process.pid }),
			);
			reg.applyHarnessName(again, "Other", "user");
			expect(again.name).toBe("picked");
			store.saveIdentity(
				"codex:t-3",
				{ name: "saved-pick", tags: [], activity: null, inbound: "accept" },
				Date.now(),
			);
			expect(
				svc.registerAgent(
					caller,
					registration({ ...codex, sessionId: "t-3", pid: process.pid }),
				).name,
			).toBe("saved-pick");
		});

		withService(({ reg }) => {
			const a = reg.upsert(input({ meta: { harnessName: "harness given" } }));
			reg.setIdentity(a, { name: "chosen" });
			reg.applyHarnessName(a, "harness renamed", "user");
			expect(a.name).toBe("chosen");
		}, new Store(pinPath));
		withService(({ reg }) => {
			expect(
				reg.upsert(input({ meta: { harnessName: "harness given" } })).name,
			).toBe("chosen");
		}, new Store(pinPath));
	});
});

test("CodexNameIndex, codexNames & hostSessionName", async () => {
	const file = join(tempDir(), "session_index.jsonl");
	const idx = new CodexNameIndex(() => file);
	const line = (id: string, name: string) =>
		`${JSON.stringify({ id, thread_name: name, updated_at: "2026-11-18" })}\n`;
	writeFileSync(file, line("t1", "First") + line("t2", "Other"));
	await idx.refresh();
	expect(idx.get("t1")).toBe("First");
	const next = line("t1", "Renamed");
	appendFileSync(file, next.slice(0, 10));
	await Promise.all([idx.refresh(), idx.refresh()]);
	expect(idx.get("t1")).toBe("First");
	appendFileSync(file, `${next.slice(10)}not json\n`);
	await idx.refresh();
	expect(idx.get("t1")).toBe("Renamed");

	writeFileSync(file, line("t1", "Recover TODO"));
	const agent = (sessionId: string | null) =>
		({ id: `codex:${sessionId}`, sessionId }) as Agent;
	expect(
		(
			await codexNames(
				[agent("t1"), agent("t2"), agent(null)],
				new CodexNameIndex(() => file),
			)
		).map((g) => [g.agent.sessionId, g.name, g.source]),
	).toEqual([["t1", "Recover TODO", "user"]]);

	const ctx = (name?: string, titleSource?: string) => ({
		sessionManager: {
			getSessionName: () => name,
			getHeader: () => ({ titleSource }),
		},
	});
	expect([
		hostSessionName("omp", ctx("A", "user"), {}),
		hostSessionName("omp", ctx("A"), {}),
		hostSessionName("pi", ctx("A"), {}),
		hostSessionName(
			"omp",
			{
				sessionManager: {
					getSessionName: () => {
						throw new Error("stale");
					},
				},
			},
			{},
		),
	]).toEqual([
		{ name: "A", source: "user" },
		{ name: "A", source: "auto" },
		{ name: "A", source: "user" },
		null,
	]);
});
