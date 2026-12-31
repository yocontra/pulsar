import { spawnSync } from "node:child_process";

const extra = process.argv.slice(2);
const env = { ...process.env, E2E_TELEMETRY_DISABLED: "1" };

const runs: Array<{ label: string; args: string[] }> = [
	{
		label: "real-desktop",
		args: [
			"e2e",
			"run",
			"--config",
			"e2e.real.config.ts",
			"--target",
			"real-desktop",
			...extra,
		],
	},
	{
		label: "desktop",
		args: [
			"e2e",
			"run",
			"--target",
			"desktop",
			"--exclude-tag",
			"phone-only",
			...extra,
		],
	},
	{
		label: "phone",
		args: ["e2e", "run", "--target", "phone", "--tag", "phone", ...extra],
	},
];

for (const run of runs) {
	console.log(`\n=== e2e: ${run.label} ===`);
	const res = spawnSync("bunx", run.args, { env, stdio: "inherit" });
	if (res.status !== 0) process.exit(res.status ?? 1);
}
