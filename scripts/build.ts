/**
 * Parallel build script: clears `dist/`, then runs the server bundle build,
 * SDK type declaration emit, and Astro static web build concurrently because
 * their outputs are disjoint (`dist/*.js`, `dist/types/`, and `dist/web/`).
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

function run(
	name: string,
	cmd: string,
	args: string[],
	after?: () => void,
): Promise<{ name: string; ok: boolean; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: ROOT,
			env: process.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		child.stdout.on("data", (c: Buffer) => chunks.push(c));
		child.stderr.on("data", (c: Buffer) => chunks.push(c));
		child.on("close", (code, signal) => {
			if (code === 0 && after) after();
			const output = Buffer.concat(chunks).toString("utf8").trimEnd();
			resolve({
				name,
				ok: code === 0 && signal === null,
				output: signal ? `${output}\n(killed by ${signal})` : output,
			});
		});
	});
}

const results = await Promise.all([
	run(
		"bundle",
		process.execPath,
		[
			"build",
			"src/cli.ts",
			"src/extension.ts",
			"src/sdk.ts",
			"--target=node",
			"--format=esm",
			"--splitting",
			"--outdir",
			"dist",
		],
		() => {
			if (process.platform !== "win32") chmodSync(join(DIST, "cli.js"), 0o755);
		},
	),
	run("sdk-types", process.execPath, [
		join(ROOT, "node_modules/typescript/bin/tsc"),
		"-p",
		"tsconfig.sdk.json",
	]),
	run("web", process.execPath, ["run", "build:web"]),
]);

let failed = false;
for (const r of results) {
	if (r.output) console.log(r.output);
	if (!r.ok) failed = true;
}
process.exit(failed ? 1 : 0);
