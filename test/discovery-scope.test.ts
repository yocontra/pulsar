import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { nativeAntigravityPid } from "../src/harnesses/antigravity-ident.ts";
import { socketPathFor } from "../src/paths.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";

// Both daemon instances, plus the standalone host, have the same name and cwd.
test.skipIf(process.platform === "win32" || !Bun.which("lsof"))(
	"native discovery keeps its own and standalone processes and excludes another Pulsar instance",
	async () => {
		const base = mkdtempSync(join(tmpdir(), "scope-"));
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "fixture",
		});
		const holders: ReturnType<typeof spawn>[] = [];
		const script = join(base, "host.ts");
		const entry = fileURLToPath(new URL("../src/daemon.ts", import.meta.url));
		writeFileSync(
			script,
			`import { Daemon } from ${JSON.stringify(entry)};
			import { spawn } from "node:child_process";
			const daemon = new Daemon({ scan: false, remote: { mode: "off" } });
			await daemon.start();
			const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
				argv0: "agy",
				stdio: ["pipe", "ignore", "ignore"],
			});
			console.log(child.pid);
			process.stdin.resume();
			process.stdin.on("end", async () => {
				child.kill();
				await daemon.stop();
				process.exit(0);
			});`,
		);
		async function host(dir: string) {
			mkdirSync(dir);
			const owner = spawn(process.execPath, [script], {
				cwd: base,
				env: { PATH: process.env.PATH, HOME: base, PULSAR_HOME: dir },
				stdio: ["pipe", "pipe", "inherit"],
			});
			holders.push(owner);
			const line = createInterface({ input: owner.stdout });
			try {
				const [pid] = await once(line, "line");
				return Number(pid);
			} finally {
				line.close();
			}
		}
		try {
			const left = join(base, "one"),
				right = join(base, "two");
			const [first, second] = await Promise.all([host(left), host(right)]);
			const ordinary = spawn(
				process.execPath,
				["-e", "process.stdin.resume()"],
				{ argv0: "agy", cwd: base, stdio: ["pipe", "ignore", "ignore"] },
			);
			holders.push(ordinary);
			const standalone = ordinary.pid!;
			const candidates = [first, second, standalone];
			expect(
				await Promise.all(candidates.map((pid) => nativeAntigravityPid(pid))),
			).toEqual([true, true, true]);
			for (const instance of [left, right]) {
				service.registry.discoverySocket = socketPathFor(instance);
				for (const harness of ["antigravity", "claude", "opencode"]) {
					await service.registry.runScan(harness, {
						intervalMs: 1,
						sessions: () =>
							candidates.map((pid) => ({
								harness,
								...(harness === "opencode"
									? { pid: null, discoveryPid: pid }
									: { pid }),
								sessionId: String(pid),
								cwd: null,
								status: "idle",
								meta: {},
							})),
					});
					expect(
						service.registry
							.live()
							.filter((row) => row.harness === harness)
							.map((row) => row.sessionId)
							.sort(),
					).toEqual(
						[
							String(instance === left ? first : second),
							String(standalone),
						].sort(),
					);
				}
			}
		} finally {
			const closed = holders.map((child) =>
				child.exitCode === null ? once(child, "exit") : Promise.resolve(),
			);
			for (const child of holders) child.stdin?.end();
			await Promise.all(closed);
			await service.stop();
			store.close();
			rmSync(base, { recursive: true, force: true });
		}
	},
	20000,
);
