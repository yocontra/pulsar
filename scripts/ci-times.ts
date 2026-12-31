/**
 * Writes .github/test-times.json from the logs of a CI run, for the shards:
 * `bun scripts/ci-times.ts <run-id>`. Run it when the shards get uneven.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const run = process.argv[2];
if (!run) throw new Error("usage: bun scripts/ci-times.ts <run-id>");
const gh = (...args: string[]) =>
	execFileSync("gh", args, {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});

const { jobs } = JSON.parse(
	gh("api", `repos/{owner}/{repo}/actions/runs/${run}/jobs?per_page=100`),
) as { jobs: { id: number; conclusion: string; labels: string[] }[] };
const times: Record<string, number> = {};
for (const job of jobs) {
	// The shards run on Linux only.
	if (
		job.conclusion !== "success" ||
		!job.labels.some((l) => l.startsWith("ubuntu"))
	)
		continue;
	const log = gh(
		"api",
		"--allow-escape-sequences",
		`repos/{owner}/{repo}/actions/jobs/${job.id}/logs`,
	);
	for (const line of stripVTControlCharacters(log).split("\n")) {
		const unit = line.match(/✓ (\S+\.test\.tsx?) .*\(([\d.]+)s\)\s*$/);
		if (unit) times[unit[1]!] = Math.round(Number(unit[2]) * 1000);
	}
}
const sorted = Object.fromEntries(
	Object.entries(times).sort(([a], [b]) => (a < b ? -1 : 1)),
);
writeFileSync(
	join(import.meta.dir, "../.github/test-times.json"),
	`${JSON.stringify(sorted, null, "\t")}\n`,
);
console.log(`${Object.keys(sorted).length} tests from run ${run}`);
