/**
 * MCP responsiveness benchmark (Node + Bun): cold start + initialize,
 * first tool call, and warm tool calls (small & 500-agent daemon).
 *
 * Run: bun scripts/bench-mcp.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";

const dir = mkdtempSync(join(tmpdir(), "pulsar-bench-mcp-"));
try {
	const sock = join(dir, "pulsar.sock");
	const daemon = new Daemon({
		socketPath: sock,
		dbPath: join(dir, "d.sqlite"),
		scan: false,
		http: false,
	});
	await daemon.start();

	const seedPool = (count: number) => {
		daemon.store.db.exec("BEGIN");
		for (let i = 0; i < count; i++) {
			daemon.service.registry.upsert({
				harness: i % 2 === 0 ? "omp" : "claude",
				sessionId: `seed-${i}`,
				pid: null,
				cwd: `/repo/proj-${i % 10}`,
				project: `proj-${i % 10}`,
				branch: `feat-${i % 20}`,
				name: `worker-${i}`,
				role: "mcp",
				status: i % 4 === 0 ? "busy" : "idle",
				tags: [`role:${i % 3 === 0 ? "reviewer" : "builder"}`],
				meta: {},
			});
		}
		daemon.store.db.exec("COMMIT");
	};

	const benchRuntime = async (label: string, runtime: string) => {
		const env = { ...process.env, PULSAR_HOME: dir, PULSAR_SOCKET: sock };
		const tCold0 = performance.now();
		const child = spawn(runtime, ["dist/cli.js", "mcp"], {
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let buf = "";
		const waiters = new Map<number, (v: unknown) => void>();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buf += chunk;
			for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				const msg = JSON.parse(line) as { id?: number };
				if (msg.id !== undefined && waiters.has(msg.id)) {
					waiters.get(msg.id)!(msg);
					waiters.delete(msg.id);
				}
			}
		});
		let seq = 1;
		const rpc = (method: string, params: Record<string, unknown> = {}) =>
			new Promise<unknown>((resolve) => {
				const id = seq++;
				waiters.set(id, resolve);
				child.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
				);
			});

		await rpc("initialize", {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "bench", version: "1" },
		});
		console.log(
			`[MCP ${label}] cold start + initialize:      ${(performance.now() - tCold0).toFixed(1)} ms`,
		);

		const tList0 = performance.now();
		await rpc("tools/list");
		console.log(
			`[MCP ${label}] tools/list:                   ${(performance.now() - tList0).toFixed(2)} ms`,
		);

		const tFirst = performance.now();
		await rpc("tools/call", { name: "list_agents", arguments: {} });
		console.log(
			`[MCP ${label}] first tool (list_agents):     ${(performance.now() - tFirst).toFixed(1)} ms`,
		);

		for (const [tool, args] of [
			["list_agents", {}],
			["inbox", {}],
			["set_identity", { activity: "benchmarking" }],
			["send", { to: "operator", body: "ping", priority: "fyi" }],
		] as const) {
			const t0 = performance.now();
			for (let i = 0; i < 30; i++)
				await rpc("tools/call", { name: tool, arguments: args });
			console.log(
				`[MCP ${label}] warm ${tool.padEnd(16)} (x30): ${((performance.now() - t0) / 30).toFixed(2)} ms`,
			);
		}
		child.kill();
		await new Promise((r) => child.once("close", r));
	};

	await benchRuntime("node (empty)", "node");
	await benchRuntime("bun  (empty)", process.execPath);

	seedPool(500);
	await benchRuntime("node (500 agents)", "node");
	await benchRuntime("bun  (500 agents)", process.execPath);

	await daemon.stop();
} finally {
	rmSync(dir, { recursive: true, force: true });
}
