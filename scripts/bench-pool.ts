import type { Database } from "bun:sqlite";
import type { PulsarService } from "../src/service/index.ts";

export function seedBenchPool(
	db: Database,
	registry: PulsarService["registry"],
	count: number,
	opts: {
		harnesses: readonly ("claude" | "codex" | "omp")[];
		projects: number;
		branches: number;
		prefix: string;
		idPrefix: string;
		busyEvery: number;
		roles: readonly [number, string, string];
		capabilities?: string[];
	},
) {
	db.exec("BEGIN");
	for (let i = 0; i < count; i++) {
		registry.upsert({
			harness: opts.harnesses[i % opts.harnesses.length]!,
			sessionId: `${opts.idPrefix}${i}`,
			pid: null,
			cwd: `/repo/proj-${i % opts.projects}`,
			project: `proj-${i % opts.projects}`,
			branch: `feat-${i % opts.branches}`,
			name: `${opts.prefix}-${i}`,
			role: "mcp",
			status: i % opts.busyEvery === 0 ? "busy" : "idle",
			tags: [`role:${i % opts.roles[0] === 0 ? opts.roles[1] : opts.roles[2]}`],
			meta: {},
			...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
		});
	}
	db.exec("COMMIT");
}
