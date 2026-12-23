import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { ciTimes, parseShard, split } from "./shard.ts";

const ROOT = join(import.meta.dir, "..");
const CACHE = join(ROOT, ".cache/test-times.json");

const filters = process.argv.slice(2);
const suites = ["test", "web/test"];
const pattern = new Bun.Glob("**/*.test.{ts,tsx}");
const all = suites
	.flatMap((suite) =>
		Array.from(pattern.scanSync({ cwd: join(ROOT, suite) }), (file) =>
			join(suite, file).replaceAll("\\", "/"),
		),
	)
	.filter((f) => filters.length === 0 || filters.some((x) => f.includes(x)))
	.sort();
// CI splits the files over jobs, for example PULSAR_TEST_SHARD=2/4.
const shard = process.env.PULSAR_TEST_SHARD
	? parseShard(process.env.PULSAR_TEST_SHARD)
	: null;
const files = shard
	? (split(all, shard.total, (f) => f, ciTimes())[shard.index - 1] ?? [])
	: all;
if (files.length === 0) {
	console.error(`no test files match ${filters.join(" ")}`);
	process.exit(1);
}

const cores = availableParallelism();
const jobs = Math.min(
	files.length,
	Math.max(
		1,
		Number(process.env.PULSAR_TEST_JOBS) ||
			(process.env.CI ? cores : Math.ceil(cores / 2)),
	),
);

let times: Record<string, number> = shard ? ciTimes() : {};
try {
	times = JSON.parse(readFileSync(CACHE, "utf8"));
} catch {}
const weight = (f: string) => times[f] ?? 1e9 + statSync(join(ROOT, f)).size;
const latencyTest = "test/event-loop.test.ts";
const queue = files
	.filter((file) => file !== latencyTest)
	.sort((a, b) => weight(b) - weight(a));

interface Result {
	file: string;
	ok: boolean;
	ms: number;
	pass: number;
	fail: number;
	skip: number;
	output: string;
}

function run(file: string): Promise<Result> {
	const start = performance.now();
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[
				"test",
				...(process.platform === "win32" || process.env.CI
					? ["--timeout=20000"]
					: []),
				`./${file}`,
			],
			{
				cwd: ROOT,
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const chunks: Buffer[] = [];
		child.stdout.on("data", (c: Buffer) => chunks.push(c));
		child.stderr.on("data", (c: Buffer) => chunks.push(c));
		child.on("close", (code, signal) => {
			const output = Buffer.concat(chunks).toString("utf8");
			const count = (word: string) =>
				Number(output.match(new RegExp(`^\\s*(\\d+) ${word}$`, "m"))?.[1] ?? 0);
			resolve({
				file,
				ok: code === 0 && signal === null,
				ms: performance.now() - start,
				pass: count("pass"),
				fail: count("fail"),
				skip: count("skip"),
				output: signal ? `${output}\n(killed by ${signal})` : output,
			});
		});
	});
}

const started = performance.now();
const results: Result[] = [];
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

async function runAndReport(file: string) {
	const r = await run(file);
	results.push(r);
	if (r.ok) console.log(`✓ ${file} ${r.pass} pass (${secs(r.ms)})`);
	else console.log(`✗ ${file} (${secs(r.ms)})\n${r.output.trimEnd()}\n`);
}

async function lane() {
	for (let file = queue.shift(); file; file = queue.shift())
		await runAndReport(file);
}
if (files.includes(latencyTest)) await runAndReport(latencyTest);
await Promise.all(Array.from({ length: jobs }, lane));

if (filters.length === 0 && !shard) {
	mkdirSync(dirname(CACHE), { recursive: true });
	writeFileSync(
		CACHE,
		JSON.stringify(
			Object.fromEntries(results.map((r) => [r.file, Math.round(r.ms)])),
		),
	);
}

const failed = results.filter((r) => !r.ok);
const sum = (k: "pass" | "fail" | "skip") =>
	results.reduce((n, r) => n + r[k], 0);
console.log(
	`\n${sum("pass")} pass, ${sum("skip")} skip, ${sum("fail")} fail across ${results.length} files, ${jobs} at a time (${secs(performance.now() - started)})`,
);
if (failed.length > 0) {
	console.log(`failed: ${failed.map((r) => r.file).join(", ")}`);
	process.exit(1);
}
