import type { EvalTask } from "./types.ts";

const SPEC = `# Task-DAG Engine Multi-Module TypeScript Library

Implement a strict TypeScript DAG workflow scheduler and analytics engine across 5 modules:
- \`src/types.ts\`: Shared domain types and \`DagError\`.
- \`src/graph.ts\`: Graph construction, cycle detection, topological ordering, ready tasks, and impact analysis.
- \`src/scheduler.ts\`: Concurrent async \`DagRunner\` with retries, fail-fast/continue, and AbortSignal cancellation.
- \`src/metrics.ts\`: Critical path computation, run summaries, and timeline formatting.
- \`src/index.ts\`: Barrel re-exporting all public symbols.

## Module Specifications

### 1. \`src/types.ts\`
Export:
- \`TaskStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled"\`
- \`DagErrorCode = "DUPLICATE_TASK" | "UNKNOWN_DEP" | "CYCLE_DETECTED" | "INVALID_CONCURRENCY"\`
- \`DagError extends Error\` with \`readonly code: DagErrorCode\` and optional \`readonly details?: string[]\`.
- \`TaskDefinition<T = unknown>\`: \`{ id: string; deps?: string[]; maxAttempts?: number; run: (ctx: { id: string; signal: AbortSignal; results: ReadonlyMap<string, unknown> }) => Promise<T> }\`
- \`TaskExecutionRecord\`: \`{ id: string; status: TaskStatus; attempts: number; startedAt?: number; endedAt?: number; durationMs: number; value?: unknown; error?: string }\`
- \`RunOptions\`: \`{ concurrency?: number; failFast?: boolean; retryDelayMs?: number; signal?: AbortSignal }\`
- \`RunReport\`: \`{ status: "succeeded" | "failed" | "cancelled"; records: Record<string, TaskExecutionRecord>; durationMs: number }\`
- \`CriticalPathResult\`: \`{ path: string[]; totalDurationMs: number }\`
- \`RunSummary\`: \`{ total: number; succeeded: number; failed: number; skipped: number; cancelled: number; maxAttemptsUsed: number; criticalPath: CriticalPathResult }\`

### 2. \`src/graph.ts\`
Export:
- \`buildDependencyMap(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>): Map<string, string[]>\` — throws \`DUPLICATE_TASK\` on duplicate ids, \`UNKNOWN_DEP\` if any dep id doesn't exist in \`tasks\` or self-depends.
- \`findCycle(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>): string[] | null\` — returns cycle node ids if cyclic, else \`null\`.
- \`topologicalOrder(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>): string[]\` — throws \`CYCLE_DETECTED\` if cyclic; deterministic lexicographical tie-breaking when multiple tasks have in-degree 0!
- \`readyTasks(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>, completed: ReadonlySet<string>, activeOrDone: ReadonlySet<string>): string[]\` — returns sorted ids of tasks not in \`activeOrDone\` whose deps are all in \`completed\`.
- \`downstreamOf(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>, taskId: string): string[]\` — returns sorted transitive dependents of \`taskId\` (excluding \`taskId\` itself).

### 3. \`src/scheduler.ts\`
Export \`executeDag(tasks: ReadonlyArray<TaskDefinition>, options?: RunOptions): Promise<RunReport>\`:
- Validates concurrency (\`>= 1\`, integer, default \`4\`; throws \`INVALID_CONCURRENCY\` otherwise), duplicate tasks, unknown deps, and cycles (via \`graph.ts\`).
- Runs ready tasks concurrently up to \`concurrency\`.
- Retries a failing task up to \`maxAttempts\` (default \`1\`) waiting \`retryDelayMs\` (default \`0\`) between attempts (respecting \`options.signal\` abort).
- If a task permanently fails:
  - All transitive downstream dependents become \`"skipped"\`.
  - If \`failFast\` (default \`true\`): abort running tasks via internal \`AbortController\`, mark remaining unstarted tasks \`"cancelled"\` (unless already transitive dependents -> \`"skipped"\`).
  - If \`failFast === false\`: independent branches continue running to completion.
- If \`options.signal\` aborts: abort in-flight tasks and mark remaining pending tasks \`"cancelled"\`. Report status is \`"cancelled"\` if aborted externally, \`"failed"\` if any task failed, else \`"succeeded"\`.

### 4. \`src/metrics.ts\`
Export:
- \`computeCriticalPath(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>, records: Record<string, TaskExecutionRecord>): CriticalPathResult\` — finds the longest dependency chain by \`durationMs\` across tasks using DAG DP.
- \`summarizeRun(tasks: ReadonlyArray<Pick<TaskDefinition, "id" | "deps">>, report: RunReport): RunSummary\` — counts statuses, \`maxAttemptsUsed\`, and attaches \`criticalPath\`.
- \`formatTimeline(report: RunReport): string\` — lines sorted by \`startedAt ?? Infinity\`, then \`id\`: \`"<id>: <status> (<durationMs>ms, attempts=<attempts>)"\`.

### 5. \`src/index.ts\`
Re-export all public exports from \`./types.ts\`, \`./graph.ts\`, \`./scheduler.ts\`, and \`./metrics.ts\`.
`;

const BASE_PACKAGE_JSON = JSON.stringify(
	{
		name: "task-dag",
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
	DagError,
	buildDependencyMap,
	computeCriticalPath,
	downstreamOf,
	executeDag,
	findCycle,
	formatTimeline,
	readyTasks,
	summarizeRun,
	topologicalOrder,
} from "./src/index.ts";

describe("task-dag grading suite", () => {
	test("buildDependencyMap detects duplicates and unknown deps", () => {
		expect(() =>
			buildDependencyMap([{ id: "a" }, { id: "a" }]),
		).toThrow(DagError);
		expect(() =>
			buildDependencyMap([{ id: "a", deps: ["missing"] }]),
		).toThrow(DagError);
	});

	test("topologicalOrder uses deterministic lexicographical order and detects cycles", () => {
		const order = topologicalOrder([
			{ id: "d", deps: ["b", "c"] },
			{ id: "c", deps: ["a"] },
			{ id: "b", deps: ["a"] },
			{ id: "a" },
		]);
		expect(order).toEqual(["a", "b", "c", "d"]);

		expect(findCycle([{ id: "a", deps: ["b"] }, { id: "b", deps: ["a"] }])).not.toBeNull();
		expect(() =>
			topologicalOrder([{ id: "a", deps: ["b"] }, { id: "b", deps: ["a"] }]),
		).toThrow(DagError);
	});

	test("readyTasks and downstreamOf work on diamond DAGs", () => {
		const tasks = [
			{ id: "a" },
			{ id: "b", deps: ["a"] },
			{ id: "c", deps: ["a"] },
			{ id: "d", deps: ["b", "c"] },
		];
		expect(readyTasks(tasks, new Set(["a"]), new Set(["a"]))).toEqual(["b", "c"]);
		expect(downstreamOf(tasks, "a")).toEqual(["b", "c", "d"]);
		expect(downstreamOf(tasks, "b")).toEqual(["d"]);
	});

	test("executeDag respects concurrency cap and passes upstream results", async () => {
		let active = 0;
		let peak = 0;
		const tasks = ["b1", "b2", "b3", "b4"].map((id) => ({
			id,
			run: async () => {
				active++;
				peak = Math.max(peak, active);
				await Bun.sleep(20);
				active--;
				return id.toUpperCase();
			},
		}));
		tasks.push({
			id: "join",
			deps: ["b1", "b2", "b3", "b4"],
			run: async ({ results }) =>
				[results.get("b1"), results.get("b4")].join("-"),
		} as never);

		const report = await executeDag(tasks, { concurrency: 2 });
		expect(report.status).toBe("succeeded");
		expect(peak).toBeLessThanOrEqual(2);
		expect(report.records.join?.value).toBe("B1-B4");
	});

	test("executeDag retries flaky tasks up to maxAttempts", async () => {
		let count = 0;
		const report = await executeDag([
			{
				id: "flaky",
				maxAttempts: 3,
				run: async () => {
					count++;
					if (count < 3) throw new Error("transient");
					return "ok";
				},
			},
		]);
		expect(report.status).toBe("succeeded");
		expect(report.records.flaky?.attempts).toBe(3);
		expect(report.records.flaky?.value).toBe("ok");
	});

	test("failFast=false continues independent branches while skipping downstream", async () => {
		const report = await executeDag(
			[
				{
					id: "root-fail",
					run: async () => {
						throw new Error("boom");
					},
				},
				{
					id: "child",
					deps: ["root-fail"],
					run: async () => "never",
				},
				{
					id: "independent",
					run: async () => 42,
				},
			],
			{ failFast: false },
		);
		expect(report.status).toBe("failed");
		expect(report.records["root-fail"]?.status).toBe("failed");
		expect(report.records.child?.status).toBe("skipped");
		expect(report.records.independent?.status).toBe("succeeded");
		expect(report.records.independent?.value).toBe(42);
	});

	test("external AbortSignal cancels DAG execution", async () => {
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 15);
		const report = await executeDag(
			[
				{
					id: "slow",
					run: async ({ signal }) => {
						await new Promise((_, rej) => {
							const t = setTimeout(() => rej(new Error("timeout")), 500);
							signal.addEventListener("abort", () => {
								clearTimeout(t);
								rej(new Error("aborted"));
							});
						});
					},
				},
				{
					id: "next",
					deps: ["slow"],
					run: async () => "x",
				},
			],
			{ signal: ac.signal },
		);
		expect(report.status).toBe("cancelled");
	});

	test("computeCriticalPath, summarizeRun, and formatTimeline", () => {
		const tasks = [
			{ id: "a" },
			{ id: "b", deps: ["a"] },
			{ id: "c", deps: ["a"] },
			{ id: "d", deps: ["b", "c"] },
		];
		const records = {
			a: { id: "a", status: "succeeded" as const, attempts: 1, startedAt: 0, endedAt: 10, durationMs: 10 },
			b: { id: "b", status: "succeeded" as const, attempts: 1, startedAt: 10, endedAt: 60, durationMs: 50 },
			c: { id: "c", status: "succeeded" as const, attempts: 2, startedAt: 10, endedAt: 25, durationMs: 15 },
			d: { id: "d", status: "succeeded" as const, attempts: 1, startedAt: 60, endedAt: 80, durationMs: 20 },
		};
		const cp = computeCriticalPath(tasks, records);
		expect(cp.path).toEqual(["a", "b", "d"]);
		expect(cp.totalDurationMs).toBe(80);
		const summary = summarizeRun(tasks, { status: "succeeded", records, durationMs: 80 });
		expect(summary.succeeded).toBe(4);
		expect(summary.maxAttemptsUsed).toBe(2);
		const timeline = formatTimeline({ status: "succeeded", records, durationMs: 80 });
		expect(timeline).toContain("b: succeeded (50ms, attempts=1)");
	});
});
`;

export const taskDagTask: EvalTask = {
	id: "task-dag",
	title: "Durable Workflow & Task DAG Engine",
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
			id: "graph",
			title: "Implement src/graph.ts",
			ownedFile: "src/graph.ts",
			instructions:
				"Implement `buildDependencyMap`, `findCycle`, `topologicalOrder`, `readyTasks`, and `downstreamOf` in `src/graph.ts` importing shared types and `DagError` from `./types.ts`.",
		},
		{
			id: "scheduler",
			title: "Implement src/scheduler.ts",
			ownedFile: "src/scheduler.ts",
			instructions:
				"Implement `executeDag` in `src/scheduler.ts` importing types from `./types.ts` and graph helpers (`buildDependencyMap`, `findCycle`, `readyTasks`, `downstreamOf`) from `./graph.ts` (do not edit `src/graph.ts`).",
		},
		{
			id: "metrics",
			title: "Implement src/metrics.ts",
			ownedFile: "src/metrics.ts",
			instructions:
				"Implement `computeCriticalPath`, `summarizeRun`, and `formatTimeline` in `src/metrics.ts` importing types from `./types.ts` and `topologicalOrder` from `./graph.ts` (do not edit `src/graph.ts`).",
		},
	],
	gradeTestCode: GRADE_TESTS,
};
