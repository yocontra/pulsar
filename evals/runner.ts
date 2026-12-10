import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	DEEPSEEK_MODEL,
	type OmpRunResult,
	runOmp,
	startIsolatedPulsar,
} from "./omp.ts";
import { kvSyncTask } from "./tasks/kv-sync.ts";
import { miniLedgerTask } from "./tasks/mini-ledger.ts";
import { taskDagTask } from "./tasks/task-dag.ts";
import type { EvalTask } from "./tasks/types.ts";

type EvalMode = "solo" | "naive-parallel" | "pulsar-swarm";

interface AgentStat {
	role: string;
	wallTimeMs: number;
	turns: number;
	totalTokens: number;
	outputTokens: number;
	toolCalls: number;
	pulsarToolCalls: number;
	exitCode: number;
}

interface ModeResult {
	taskId: string;
	mode: EvalMode;
	wallTimeMs: number;
	totalTokens: number;
	outputTokens: number;
	inputTokens: number;
	cacheReadTokens: number;
	costUsd: number;
	turns: number;
	toolCalls: number;
	pulsarToolCalls: number;
	mergeConflicts: number;
	tscOk: boolean;
	testsPassed: number;
	testsFailed: number;
	testsTotal: number;
	passRate: number;
	effectiveness: number;
	agents: AgentStat[];
	errorSummary?: string;
}

const TASKS: Record<string, EvalTask> = {
	"mini-ledger": miniLedgerTask,
	"task-dag": taskDagTask,
	"kv-sync": kvSyncTask,
};

const ROOT = resolve(import.meta.dir, "..");
const TSC_BIN = join(ROOT, "node_modules", ".bin", "tsc");

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
	try {
		const out = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, out: out.trim() };
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string; message?: string };
		return {
			ok: false,
			out: `${e.stdout ?? ""}\n${e.stderr ?? e.message ?? ""}`.trim(),
		};
	}
}

function initRepo(task: EvalTask): string {
	const dir = mkdtempSync(join(tmpdir(), `pulsar-eval-${task.id}-`));
	for (const [rel, content] of Object.entries(task.seedFiles)) {
		const full = join(dir, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
	writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
	git(dir, ["init", "-b", "main"]);
	git(dir, ["config", "user.email", "eval@pulsar.local"]);
	git(dir, ["config", "user.name", "Pulsar Eval"]);
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-m", "chore: seed spec"]);
	return dir;
}

function createWorktree(repoDir: string, name: string, branch: string): string {
	const wt = join(dirname(repoDir), `${branch}-${name}-${Date.now()}`);
	const res = git(repoDir, ["worktree", "add", "-b", branch, wt, "main"]);
	if (!res.ok) throw new Error(`worktree add failed: ${res.out}`);
	return wt;
}

function removeWorktree(repoDir: string, wt: string) {
	git(repoDir, ["worktree", "remove", "--force", wt]);
	rmSync(wt, { recursive: true, force: true });
}

function summarizeAgent(role: string, r: OmpRunResult): AgentStat {
	return {
		role,
		wallTimeMs: r.wallTimeMs,
		turns: r.turns,
		totalTokens: r.totalTokens,
		outputTokens: r.outputTokens,
		toolCalls: r.toolCalls,
		pulsarToolCalls: r.pulsarToolCalls,
		exitCode: r.exitCode,
	};
}

function gradeRepo(repoDir: string, task: EvalTask) {
	let tscOk = false;
	try {
		execFileSync(TSC_BIN, ["--noEmit"], {
			cwd: repoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		tscOk = true;
	} catch {
		tscOk = false;
	}

	const testFile = join(repoDir, ".eval-grade.test.ts");
	writeFileSync(testFile, task.gradeTestCode);
	let testsPassed = 0;
	let testsFailed = 0;
	let errorSummary = "";

	// Parse expected total tests from test(...) declarations in gradeTestCode
	const expectedTotal = (task.gradeTestCode.match(/\btest\(/g) ?? []).length;

	try {
		const out = execFileSync("bun", ["test", testFile], {
			cwd: repoDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		const passMatch = /(\d+)\s+pass/.exec(out);
		const failMatch = /(\d+)\s+fail/.exec(out);
		testsPassed = passMatch ? Number(passMatch[1]) : expectedTotal;
		testsFailed = failMatch ? Number(failMatch[1]) : 0;
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string; message?: string };
		const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
		const passMatch = /(\d+)\s+pass/.exec(combined);
		const failMatch = /(\d+)\s+fail/.exec(combined);
		testsPassed = passMatch ? Number(passMatch[1]) : 0;
		testsFailed = failMatch
			? Number(failMatch[1])
			: Math.max(expectedTotal - testsPassed, 1);
		errorSummary = combined.replaceAll(repoDir, "<repo>").trim().slice(0, 500);
	} finally {
		rmSync(testFile, { force: true });
	}

	const testsTotal = Math.max(expectedTotal, testsPassed + testsFailed, 1);
	const passRate = testsPassed / testsTotal;
	return {
		tscOk,
		testsPassed,
		testsFailed,
		testsTotal,
		passRate,
		errorSummary,
	};
}

function aggregateMetrics(
	taskId: string,
	mode: EvalMode,
	wallTimeMs: number,
	runs: Array<{ role: string; res: OmpRunResult }>,
	mergeConflicts: number,
	grade: ReturnType<typeof gradeRepo>,
): ModeResult {
	let totalTokens = 0;
	let outputTokens = 0;
	let inputTokens = 0;
	let cacheReadTokens = 0;
	let costUsd = 0;
	let turns = 0;
	let toolCalls = 0;
	let pulsarToolCalls = 0;
	for (const { res } of runs) {
		totalTokens += res.totalTokens;
		outputTokens += res.outputTokens;
		inputTokens += res.inputTokens;
		cacheReadTokens += res.cacheReadTokens;
		costUsd += res.costUsd;
		turns += res.turns;
		toolCalls += res.toolCalls;
		pulsarToolCalls += res.pulsarToolCalls;
	}
	const quality = grade.passRate * (grade.tscOk ? 1 : 0.5);
	const effectiveness = quality / Math.max(wallTimeMs / 60_000, 0.01);
	return {
		taskId,
		mode,
		wallTimeMs,
		totalTokens,
		outputTokens,
		inputTokens,
		cacheReadTokens,
		costUsd: Number(costUsd.toFixed(6)),
		turns,
		toolCalls,
		pulsarToolCalls,
		mergeConflicts,
		tscOk: grade.tscOk,
		testsPassed: grade.testsPassed,
		testsFailed: grade.testsFailed,
		testsTotal: grade.testsTotal,
		passRate: Number(grade.passRate.toFixed(4)),
		effectiveness: Number(effectiveness.toFixed(3)),
		agents: runs.map((r) => summarizeAgent(r.role, r.res)),
		...(grade.errorSummary ? { errorSummary: grade.errorSummary } : {}),
	};
}

async function runSolo(
	task: EvalTask,
	maxTimeSec: number,
): Promise<ModeResult> {
	const repo = initRepo(task);
	const start = performance.now();
	try {
		const prompt = `Read SPEC.md carefully and implement the complete TypeScript library cleanly across:
- ${task.contractFile}
- ${task.slices.map((s) => s.ownedFile).join("\n- ")}
- ${task.indexFile}

Verify with \`${TSC_BIN} --noEmit\` before finishing.`;
		const res = await runOmp({
			cwd: repo,
			prompt,
			maxTimeSec,
		});
		const wallTimeMs = Math.round(performance.now() - start);
		const grade = gradeRepo(repo, task);
		return aggregateMetrics(
			task.id,
			"solo",
			wallTimeMs,
			[{ role: "solo", res }],
			0,
			grade,
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
}

async function runNaiveParallel(
	task: EvalTask,
	maxTimeSec: number,
): Promise<ModeResult> {
	const repo = initRepo(task);
	const wts: Array<{ branch: string; dir: string }> = [];
	const start = performance.now();
	let mergeConflicts = 0;
	try {
		const runs = await Promise.all(
			task.slices.map(async (slice, idx) => {
				const branch = `naive-${slice.id}`;
				const wt = createWorktree(repo, `w${idx + 1}`, branch);
				wts.push({ branch, dir: wt });
				const prompt = `Read SPEC.md. You are working independently in parallel with 2 other developers who own the other modules.
Implement ONLY your slice (${slice.ownedFile}) AND define any shared types you need in ${task.contractFile} (and export your module in ${task.indexFile} if helpful) so your branch compiles under \`${TSC_BIN} --noEmit\`.
Commit your changes cleanly on branch ${branch} with git.`;
				const res = await runOmp({ cwd: wt, prompt, maxTimeSec });
				git(wt, ["add", "-A"]);
				if (git(wt, ["status", "--porcelain"]).out.length > 0) {
					git(wt, ["commit", "-m", `feat: ${slice.id}`]);
				}
				return { role: slice.id, res };
			}),
		);

		for (const { branch } of wts) {
			const m = git(repo, ["merge", "--no-edit", branch]);
			if (!m.ok) {
				mergeConflicts++;
				// Keep incoming changes for non-conflicting files, resolve conflicts with -X theirs retry
				git(repo, ["merge", "--abort"]);
				const retry = git(repo, ["merge", "-X", "theirs", "--no-edit", branch]);
				if (!retry.ok) git(repo, ["merge", "--abort"]);
			}
		}

		const wallTimeMs = Math.round(performance.now() - start);
		const grade = gradeRepo(repo, task);
		return aggregateMetrics(
			task.id,
			"naive-parallel",
			wallTimeMs,
			runs,
			mergeConflicts,
			grade,
		);
	} finally {
		for (const { dir } of wts) removeWorktree(repo, dir);
		rmSync(repo, { recursive: true, force: true });
	}
}

async function runPulsarSwarm(
	task: EvalTask,
	maxTimeSec: number,
): Promise<ModeResult> {
	const repo = initRepo(task);
	const pulsar = await startIsolatedPulsar();
	const wts: Array<{ branch: string; dir: string; id: string }> = [];
	const runs: Array<{ role: string; res: OmpRunResult }> = [];
	const start = performance.now();
	let mergeConflicts = 0;

	try {
		// Stage 1: Coordinator locks src/types.ts + src/index.ts barrel & creates Swarm Room + Lane in ONE call
		const barrelExports = [
			task.contractFile,
			...task.slices.map((s) => s.ownedFile),
		]
			.map((f) => `export * from "./${f.replace(/^src\//, "")}";`)
			.join("\n");
		const coordPrompt = `You are the Pulsar Swarm Coordinator ("coordinator"). Finish in 2-3 turns max:
1. Read SPEC.md.
2. Write ${task.contractFile} (all shared types and error classes from SPEC.md) AND write ${task.indexFile} with:
${barrelExports}
3. Call pulsar_lane(action="create", slug="${task.id}", title="${task.title}", goal="Implement all modules against src/types.ts", contract=<concise exact exported function/class/method signatures across all 3 implementation files>, tasks_json=${JSON.stringify(
			JSON.stringify(
				task.slices.map((s, i) => ({
					id: s.id,
					title: s.title,
					description: s.instructions,
					deps: [],
					files: [s.ownedFile],
					priority: 10 - i,
				})),
			),
		)}).
Do NOT run tsc, tests, or git commands; stop immediately once the files and lane exist.`;

		const coordRes = await runOmp({
			cwd: repo,
			prompt: coordPrompt,
			pulsarHome: pulsar.home,
			agentName: "coordinator",
			maxTimeSec,
		});
		runs.push({ role: "coordinator-plan", res: coordRes });
		git(repo, ["add", "-A"]);
		if (git(repo, ["status", "--porcelain"]).out.length > 0) {
			git(repo, [
				"commit",
				"-m",
				"chore: lock shared types contract and barrel",
			]);
		}

		// Stage 2: Launch 3 parallel worktree workers using single-call rich `lane claim`
		const workerRuns = await Promise.all(
			task.slices.map(async (slice, idx) => {
				const branch = `swarm-${slice.id}`;
				const wt = createWorktree(repo, `w${idx + 1}`, branch);
				wts.push({ branch, dir: wt, id: slice.id });
				const workerName = `worker-${idx + 1}`;
				const prompt = `You are ${workerName} in a Pulsar swarm. Finish in 3 turns max:
1. In parallel: call pulsar_lane(action="claim", slug="${task.id}") AND read SPEC.md and ${task.contractFile}. (pulsar_lane claim already gives you your task, owned files, and pinned contract—never call pulsar_set_identity, pulsar_room, or lane get.)
2. Write ONLY your claimed owned file implementing every requirement in SPEC.md and matching ${task.contractFile} and the pinned contract 100%. Never edit ${task.contractFile}, ${task.indexFile}, or sibling files; do NOT run tsc or git.
3. Call pulsar_lane(action="complete", task_id=<id>, result="implemented <exports>") and stop immediately.`;
				const res = await runOmp({
					cwd: wt,
					prompt,
					pulsarHome: pulsar.home,
					agentName: workerName,
					maxTimeSec,
				});
				git(wt, ["add", "-A"]);
				if (git(wt, ["status", "--porcelain"]).out.length > 0) {
					git(wt, ["commit", "-m", `feat: ${slice.id}`]);
				}
				return { role: workerName, res };
			}),
		);
		runs.push(...workerRuns);

		// Stage 3: Merge worker branches onto main; only launch Integrator LLM if tsc --noEmit reports errors
		for (const { branch } of wts) {
			const m = git(repo, ["merge", "--no-edit", branch]);
			if (!m.ok) {
				mergeConflicts++;
				git(repo, ["merge", "--abort"]);
				git(repo, ["merge", "-X", "theirs", "--no-edit", branch]);
			}
		}

		let precheckErr = "";
		try {
			execFileSync(TSC_BIN, ["--noEmit"], {
				cwd: repo,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			const e = err as { stdout?: string; stderr?: string };
			precheckErr = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim();
		}

		if (precheckErr) {
			const integratePrompt = `You are the Pulsar Swarm Integrator.
All worker branches merged into this repo, and \`tsc --noEmit\` reported these errors:
\`\`\`
${precheckErr.slice(0, 3000)}
\`\`\`
Fix the contract/export mismatches in ${task.indexFile} or modules until \`${TSC_BIN} --noEmit\` exits 0, then stop immediately.`;
			const intRes = await runOmp({
				cwd: repo,
				prompt: integratePrompt,
				pulsarHome: pulsar.home,
				agentName: "integrator",
				maxTimeSec,
			});
			runs.push({ role: "integrator", res: intRes });
		}

		const wallTimeMs = Math.round(performance.now() - start);
		const grade = gradeRepo(repo, task);
		return aggregateMetrics(
			task.id,
			"pulsar-swarm",
			wallTimeMs,
			runs,
			mergeConflicts,
			grade,
		);
	} finally {
		for (const { dir } of wts) removeWorktree(repo, dir);
		await pulsar.stop();
		rmSync(repo, { recursive: true, force: true });
	}
}

function parseArgs(argv: string[]) {
	let round = 1;
	let taskIds = Object.keys(TASKS);
	let modes: EvalMode[] = ["solo", "naive-parallel", "pulsar-swarm"];
	let maxTimeSec = 240;

	for (const arg of argv) {
		if (arg.startsWith("--round=")) round = Number(arg.slice(8)) || 1;
		else if (arg.startsWith("--tasks="))
			taskIds = arg
				.slice(8)
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		else if (arg.startsWith("--modes="))
			modes = arg
				.slice(8)
				.split(",")
				.map((s) => s.trim() as EvalMode)
				.filter(Boolean);
		else if (arg.startsWith("--max-time="))
			maxTimeSec = Number(arg.slice(11)) || 240;
	}
	return { round, taskIds, modes, maxTimeSec };
}

function printSummary(results: ModeResult[]) {
	console.log("\n=== Pulsar Multi-Agent Swarm Eval Results ===");
	console.log(`Model: ${DEEPSEEK_MODEL} (via omp)\n`);
	for (const r of results) {
		console.log(
			`${r.taskId.padEnd(12)} | ${r.mode.padEnd(15)} | ${(r.wallTimeMs / 1000).toFixed(1).padStart(6)}s | pass ${r.testsPassed}/${r.testsTotal} (${(r.passRate * 100).toFixed(0)}%) | tsc:${r.tscOk ? "OK" : "FAIL"} | conflicts:${r.mergeConflicts} | tokens:${String(r.totalTokens).padStart(6)} | eff:${r.effectiveness.toFixed(3)}`,
		);
	}

	const byMode = new Map<EvalMode, ModeResult[]>();
	for (const r of results) {
		const list = byMode.get(r.mode) ?? [];
		list.push(r);
		byMode.set(r.mode, list);
	}
	console.log("\n--- Aggregates by Mode ---");
	const avgs = new Map<
		EvalMode,
		{ wall: number; eff: number; pass: number; tokens: number }
	>();
	for (const [mode, list] of byMode) {
		const avg = {
			wall: list.reduce((s, r) => s + r.wallTimeMs, 0) / list.length,
			eff: list.reduce((s, r) => s + r.effectiveness, 0) / list.length,
			pass: list.reduce((s, r) => s + r.passRate, 0) / list.length,
			tokens: list.reduce((s, r) => s + r.totalTokens, 0) / list.length,
		};
		avgs.set(mode, avg);
		console.log(
			`${mode.padEnd(15)} | avgWall ${(avg.wall / 1000).toFixed(1)}s | avgPass ${(avg.pass * 100).toFixed(1)}% | avgTokens ${Math.round(avg.tokens)} | avgEff ${avg.eff.toFixed(3)}`,
		);
	}
	const sw = avgs.get("pulsar-swarm");
	const solo = avgs.get("solo");
	const naive = avgs.get("naive-parallel");
	if (sw && solo) {
		console.log(
			`\nPulsar Swarm vs Solo: speedup ${(solo.wall / sw.wall).toFixed(2)}x | effectiveness ${(sw.eff / Math.max(solo.eff, 0.001)).toFixed(2)}x`,
		);
	}
	if (sw && naive) {
		console.log(
			`Pulsar Swarm vs Naive-Parallel: speedup ${(naive.wall / sw.wall).toFixed(2)}x | effectiveness ${(sw.eff / Math.max(naive.eff, 0.001)).toFixed(2)}x`,
		);
	}
}

async function main() {
	const { round, taskIds, modes, maxTimeSec } = parseArgs(
		process.argv.slice(2),
	);
	const results: ModeResult[] = [];

	for (const id of taskIds) {
		const task = TASKS[id];
		if (!task) throw new Error(`Unknown eval task: ${id}`);
		for (const mode of modes) {
			console.log(`[round ${round}] running ${id} (${mode})...`);
			const res =
				mode === "solo"
					? await runSolo(task, maxTimeSec)
					: mode === "naive-parallel"
						? await runNaiveParallel(task, maxTimeSec)
						: await runPulsarSwarm(task, maxTimeSec);
			results.push(res);
			console.log(
				`[round ${round}] done ${id} (${mode}): ${(res.wallTimeMs / 1000).toFixed(1)}s, pass ${res.testsPassed}/${res.testsTotal}, tsc=${res.tscOk}, eff=${res.effectiveness}`,
			);
		}
	}

	printSummary(results);

	const outDir = join(ROOT, "evals", "results");
	mkdirSync(outDir, { recursive: true });
	const outPath = join(outDir, `round-${round}.json`);
	writeFileSync(
		outPath,
		JSON.stringify(
			{
				round,
				model: DEEPSEEK_MODEL,
				timestamp: new Date().toISOString(),
				results,
			},
			null,
			2,
		),
	);
	console.log(`\nSaved round report to evals/results/round-${round}.json`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
