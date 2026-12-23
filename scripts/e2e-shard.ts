/**
 * Runs one shard of the Chromium browser tests, balanced by measured time:
 * `bun scripts/e2e-shard.ts 2/14`. Playwright's own --shard balances by count.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciTimes, parseShard, split } from "./shard.ts";

const { index, total } = parseShard(process.argv[2] ?? "");
const playwright = ["playwright", "test", "-c", "web/playwright.config.ts"];

const listed = spawnSync("bunx", [...playwright, "--list"], {
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
});
if (listed.status !== 0) {
	console.error(listed.stdout + listed.stderr);
	process.exit(1);
}
const all = listed.stdout
	.split("\n")
	.map((l) => l.trim())
	.filter((l) => l.startsWith("["));
const count = Number(listed.stdout.match(/^Total: (\d+) tests?/m)?.[1]);
if (all.length !== count)
	throw new Error(`read ${all.length} of ${count} tests from the list`);

// full.yml runs WebKit and the layout checks.
const tests = all.filter(
	(l) => !l.startsWith("[ios]") && !l.includes("overflow.both.e2e.ts"),
);
// The line number changes with each edit, so it is not part of the key.
const key = (l: string) => l.replace(/:\d+:\d+ › /, " › ");
// Playwright starts tests in file order, so a long test can start last and
// leave the other workers idle. Each worker gets its own balanced list instead.
const workers = Number(process.env.PULSAR_E2E_WORKERS) || 4;
const lanes = split(tests, total * workers, key, ciTimes())
	.filter((_, lane) => lane % total === index - 1)
	.filter((lane) => lane.length > 0);
console.log(
	`shard ${index}/${total}: ${lanes.flat().length} of ${tests.length} tests in ${lanes.length} lanes`,
);

const lists = mkdtempSync(join(tmpdir(), "pulsar-shard-"));
function playwrightLane(lane: number, ...args: string[]): Promise<number> {
	const child = spawn(
		"bunx",
		[...playwright, "--output", `web/test-results/lane-${lane}`, ...args],
		{
			stdio: ["ignore", "inherit", "inherit"],
			env: {
				...process.env,
				PULSAR_E2E_WORKERS: "1",
				PULSAR_E2E_LANE: String(lane),
			},
		},
	);
	return new Promise((resolve) =>
		child.on("close", (code) => resolve(code ?? 1)),
	);
}

// A trace costs about a third of the time, so only the failures get one, in a
// second run. That run does not change the result.
const codes = await Promise.all(
	lanes.map(async (lane, n) => {
		const file = join(lists, `${n}.txt`);
		writeFileSync(file, `${lane.join("\n")}\n`);
		const code = await playwrightLane(
			n,
			"--fully-parallel",
			"--trace",
			"off",
			"--test-list",
			file,
		);
		if (code !== 0) {
			console.log("Running the failed tests again to record traces.");
			await playwrightLane(n, "--last-failed", "--trace", "on");
		}
		return code;
	}),
);
process.exit(codes.some((code) => code !== 0) ? 1 : 0);
