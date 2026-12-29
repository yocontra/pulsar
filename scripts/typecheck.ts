import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const TSRS = join(ROOT, "node_modules/.bin/tsrs");
const CACHE = join(ROOT, ".cache", "tsrs");
mkdirSync(CACHE, { recursive: true });
const PROJECTS = [
	"tsconfig.json",
	"tsconfig.sdk.json",
	"tsconfig.web-sdk.json",
	"test/tsconfig.json",
	"web/tsconfig.json",
	"web/tsconfig.node.json",
];

const results = await Promise.all(
	PROJECTS.map(
		(p) =>
			new Promise<{ project: string; ok: boolean; output: string }>(
				(resolve) => {
					const slug = p.replaceAll("/", "-").replace(/\.json$/, "");
					const child = spawn(
						TSRS,
						[
							"--noEmit",
							"--incremental",
							"--tsBuildInfoFile",
							join(CACHE, `${slug}.tsbuildinfo`),
							"-p",
							p,
						],
						{
							cwd: ROOT,
							stdio: ["ignore", "pipe", "pipe"],
						},
					);
					let output = "";
					child.stdout.on("data", (c) => (output += c));
					child.stderr.on("data", (c) => (output += c));
					child.on("close", (code) =>
						resolve({ project: p, ok: code === 0, output }),
					);
				},
			),
	),
);

let failed = false;
for (const r of results) {
	if (r.ok) continue;
	failed = true;
	console.log(`tsrs -p ${r.project}:\n${r.output.trimEnd()}\n`);
}
process.exit(failed ? 1 : 0);
