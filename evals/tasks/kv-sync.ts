import type { EvalTask } from "./types.ts";

const SPEC = `# KV-Sync Vector-Clock Multi-Module TypeScript Library

Implement a distributed key-value CRDT store using vector clocks and anti-entropy delta sync across 5 modules:
- \`src/types.ts\`: Domain types (\`VectorClock\`, \`ClockOrder\`, \`KvRecord\`, \`SyncDelta\`, \`SyncReport\`, \`KvSyncError\`).
- \`src/clock.ts\`: Pure vector clock arithmetic (\`tickClock\`, \`mergeClock\`, \`compareClocks\`, \`dominatesOrEqual\`).
- \`src/store.ts\`: Stateful \`KvReplica\` with put, delete tombstones, delta generation, and anti-entropy merge.
- \`src/protocol.ts\`: Multi-replica gossip sync, partition healing, and deterministic conflict auditing.
- \`src/index.ts\`: Clean barrel re-exporting all public types, classes, and functions.

## Module Specifications

### 1. \`src/types.ts\`
Export:
- \`VectorClock = Record<string, number>\`
- \`ClockOrder = "before" | "after" | "equal" | "concurrent"\`
- \`KvRecord<V = unknown>\`: \`{ key: string; value?: V; tombstone: boolean; clock: VectorClock; updatedAt: number; origin: string }\`
- \`SyncDelta<V = unknown>\`: \`{ fromReplica: string; records: Array<KvRecord<V>>; senderClock: VectorClock }\`
- \`ConflictEvent<V = unknown>\`: \`{ key: string; local: KvRecord<V>; incoming: KvRecord<V>; winner: "local" | "incoming" }\`
- \`SyncReport<V = unknown>\`: \`{ applied: number; ignored: number; conflicts: Array<ConflictEvent<V>> }\`
- \`KvSyncError extends Error\` with \`readonly code: "INVALID_REPLICA_ID" | "INVALID_KEY" | "INVALID_CLOCK"\`.

### 2. \`src/clock.ts\`
Export:
- \`cloneClock(clock: VectorClock): VectorClock\`
- \`tickClock(clock: VectorClock, replicaId: string): VectorClock\` — validates non-empty replicaId (\`INVALID_REPLICA_ID\`), returns new clock with \`replicaId\` incremented by 1.
- \`mergeClock(a: VectorClock, b: VectorClock): VectorClock\` — component-wise \`Math.max\`.
- \`compareClocks(a: VectorClock, b: VectorClock): ClockOrder\`:
  - \`"equal"\` if all keys have identical counters (treating missing keys as 0).
  - \`"before"\` if \`a <= b\` for all keys and \`a < b\` for at least one.
  - \`"after"\` if \`a >= b\` for all keys and \`a > b\` for at least one.
  - \`"concurrent"\` otherwise.
- \`dominatesOrEqual(a: VectorClock, b: VectorClock): boolean\`

### 3. \`src/store.ts\`
Export \`class KvReplica<V = unknown>\`:
- Constructor \`(readonly replicaId: string)\` — throws \`INVALID_REPLICA_ID\` if blank.
- \`set(key: string, value: V, updatedAt?: number): KvRecord<V>\` — validates non-empty key (\`INVALID_KEY\`), advances replica clock (merged with previous key clock if any), writes record with \`tombstone: false\`.
- \`delete(key: string, updatedAt?: number): KvRecord<V>\` — writes tombstone \`{ tombstone: true, value: undefined }\` with ticked clock.
- \`get(key: string): V | undefined\` — \`undefined\` if missing or tombstoned.
- \`getRecord(key: string): KvRecord<V> | undefined\` — returns raw cloned record including tombstones.
- \`keys(): string[]\` — sorted live (non-tombstoned) keys.
- \`deltaSince(remoteClock: VectorClock): SyncDelta<V>\` — returns all records whose clocks are NOT dominated by or equal to \`remoteClock\` (\`!dominatesOrEqual(remoteClock, r.clock)\`), plus replica's current summary clock.
- \`applyDelta(delta: SyncDelta<V>): SyncReport<V>\`:
  - Merges \`delta.senderClock\` into replica's vector clock.
  - For each incoming record:
    - If no local record exists -> apply (\`applied++\`).
    - Compare \`compareClocks(local.clock, incoming.clock)\`:
      - \`"before"\`: incoming strictly newer -> apply (\`applied++\`).
      - \`"after"\` or \`"equal"\`: ignore (\`ignored++\`).
      - \`"concurrent"\`: deterministic LWW tie-break: higher \`updatedAt\` wins; if tied, lexicographically higher \`origin\` wins; merge clocks (\`mergeClock(local.clock, incoming.clock)\`) into the winning stored record so subsequent rounds dominate both! Record a \`ConflictEvent\` in \`report.conflicts\`.
- \`pruneTombstones(minStableClock: VectorClock): number\` — removes tombstoned keys whose clocks satisfy \`dominatesOrEqual(minStableClock, rec.clock)\`, returns count removed.

### 4. \`src/protocol.ts\`
Export:
- \`syncPair<V>(a: KvReplica<V>, b: KvReplica<V>): { aToB: SyncReport<V>; bToA: SyncReport<V> }\` — symmetric anti-entropy exchange bringing both replicas into convergence.
- \`syncMesh<V>(replicas: ReadonlyArray<KvReplica<V>>): { rounds: number; totalApplied: number; totalConflicts: number; converged: boolean }\` — synchronizes all replicas and checks every replica's live key/value map agrees.
- \`computeCommonClock<V>(replicas: ReadonlyArray<KvReplica<V>>): VectorClock\` — component-wise \`Math.min\` across replica clock keys present in all replicas (safe causal floor for tombstone pruning).

### 5. \`src/index.ts\`
Re-export everything publicly from \`./types.ts\`, \`./clock.ts\`, \`./store.ts\`, and \`./protocol.ts\`.
`;

const BASE_PACKAGE_JSON = JSON.stringify(
	{
		name: "kv-sync",
		version: "0.1.0",
		type: "module",
		scripts: { typecheck: "tsc --noEmit" },
	},
	null,
	2,
);

const BASE_TSCONFIG = JSON.stringify(
	{
		compilerOptions: {
			target: "ES2023",
			module: "ESNext",
			moduleResolution: "Bundler",
			strict: true,
			noUncheckedIndexedAccess: true,
			allowImportingTsExtensions: true,
			noEmit: true,
			skipLibCheck: true,
		},
		include: ["src/**/*.ts"],
	},
	null,
	2,
);

const GRADE_TESTS = `
import { describe, expect, test } from "bun:test";
import {
	KvReplica,
	KvSyncError,
	compareClocks,
	computeCommonClock,
	dominatesOrEqual,
	mergeClock,
	syncMesh,
	syncPair,
	tickClock,
} from "./src/index.ts";

describe("kv-sync grading suite", () => {
	test("vector clock compare handles missing keys as 0 and detects concurrency", () => {
		const a = tickClock({}, "r1");
		const b = tickClock({}, "r2");
		expect(compareClocks(a, b)).toBe("concurrent");
		expect(compareClocks({}, {})).toBe("equal");
		const m = mergeClock(a, b);
		expect(compareClocks(a, m)).toBe("before");
		expect(compareClocks(m, b)).toBe("after");
		expect(dominatesOrEqual(m, a)).toBe(true);
		expect(dominatesOrEqual(a, m)).toBe(false);
	});

	test("KvReplica rejects blank replicaId and keys with KvSyncError", () => {
		expect(() => new KvReplica("  ")).toThrow(KvSyncError);
		const r = new KvReplica("r1");
		expect(() => r.set("", 1)).toThrow(KvSyncError);
	});

	test("writes, deletes, and tombstones work properly", () => {
		const r = new KvReplica<string>("r1");
		r.set("k1", "v1", 10);
		expect(r.get("k1")).toBe("v1");
		expect(r.keys()).toEqual(["k1"]);
		r.delete("k1", 20);
		expect(r.get("k1")).toBeUndefined();
		expect(r.keys()).toEqual([]);
		expect(r.getRecord("k1")?.tombstone).toBe(true);
	});

	test("concurrent write resolution converges identically in both directions", () => {
		const a = new KvReplica<string>("node-a");
		const b = new KvReplica<string>("node-b");

		a.set("theme", "light", 100);
		b.set("theme", "dark", 200);

		const report = syncPair(a, b);
		expect(a.get("theme")).toBe("dark");
		expect(b.get("theme")).toBe("dark");
		expect(report.aToB.conflicts.length + report.bToA.conflicts.length).toBeGreaterThanOrEqual(1);

		// Tied timestamp breaks deterministically by higher origin ("node-b" > "node-a")
		a.set("lang", "en", 500);
		b.set("lang", "fr", 500);
		syncPair(a, b);
		expect(a.get("lang")).toBe("fr");
		expect(b.get("lang")).toBe("fr");
	});

	test("deltaSince filters already-known writes and syncMesh converges 3 partitioned nodes", () => {
		const a = new KvReplica<number>("a");
		const b = new KvReplica<number>("b");
		const c = new KvReplica<number>("c");

		a.set("x", 1, 10);
		b.set("y", 2, 20);
		c.set("z", 3, 30);
		c.set("x", 99, 40);

		const res = syncMesh([a, b, c]);
		expect(res.converged).toBe(true);
		for (const node of [a, b, c]) {
			expect(node.get("x")).toBe(99);
			expect(node.get("y")).toBe(2);
			expect(node.get("z")).toBe(3);
			expect(node.keys()).toEqual(["x", "y", "z"]);
		}
		const delta = a.deltaSince({ a: 99, b: 99, c: 99 });
		expect(delta.records).toHaveLength(0);
	});

	test("computeCommonClock and pruneTombstones safely collect stale tombstones", () => {
		const a = new KvReplica<string>("a");
		const b = new KvReplica<string>("b");
		a.set("tmp", "val", 10);
		syncPair(a, b);
		a.delete("tmp", 20);
		syncPair(a, b);

		const floor = computeCommonClock([a, b]);
		expect(a.pruneTombstones(floor)).toBe(1);
		expect(b.pruneTombstones(floor)).toBe(1);
		expect(a.getRecord("tmp")).toBeUndefined();
	});
});
`;

export const kvSyncTask: EvalTask = {
	id: "kv-sync",
	title: "Vector-Clock CRDT KV Sync Engine",
	specMarkdown: SPEC,
	contractFile: "src/types.ts",
	indexFile: "src/index.ts",
	seedFiles: {
		"package.json": BASE_PACKAGE_JSON,
		"tsconfig.json": BASE_TSCONFIG,
		"SPEC.md": SPEC,
	},
	slices: [
		{
			id: "clock",
			title: "Implement src/clock.ts",
			ownedFile: "src/clock.ts",
			instructions:
				"Implement `cloneClock`, `tickClock`, `mergeClock`, `compareClocks`, and `dominatesOrEqual` in `src/clock.ts` importing shared types and `KvSyncError` from `./types.ts`.",
		},
		{
			id: "store",
			title: "Implement src/store.ts",
			ownedFile: "src/store.ts",
			instructions:
				"Implement `KvReplica` in `src/store.ts` importing types from `./types.ts` and vector-clock helpers from `./clock.ts` (do not edit `src/clock.ts`).",
		},
		{
			id: "protocol",
			title: "Implement src/protocol.ts",
			ownedFile: "src/protocol.ts",
			instructions:
				"Implement `syncPair`, `syncMesh`, and `computeCommonClock` in `src/protocol.ts` importing types from `./types.ts`, helpers from `./clock.ts`, and `KvReplica` from `./store.ts` (do not edit `src/clock.ts` or `src/store.ts`).",
		},
	],
	gradeTestCode: GRADE_TESTS,
};
