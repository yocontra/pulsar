import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { nativeAntigravityPid } from "../src/harnesses/antigravity-ident.ts";
import { socketPathFor } from "../src/paths.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";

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
		const path = process.env.PATH;
		const script = join(base, "host.ts");
		const entry = fileURLToPath(new URL("../src/daemon.ts", import.meta.url));
		writeFileSync(
			script,
			`import { Daemon } from ${JSON.stringify(entry)};
import { spawn } from "node:child_process";
const daemon = new Daemon({ scan: false, remote: { mode: "off" } });
await daemon.start();
const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { argv0: "agy", stdio: ["pipe", "ignore", "ignore"] });
console.log(child.pid);
process.stdin.resume();
process.stdin.on("end", async () => { child.kill(); await daemon.stop(); process.exit(0); });`,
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
				return Number((await once(line, "line"))[0]);
			} finally {
				line.close();
			}
		}
		try {
			const [left, right] = [join(base, "one"), join(base, "two")];
			const [first, second] = await Promise.all([host(left), host(right)]);
			const ordinary = spawn(
				process.execPath,
				["-e", "process.stdin.resume()"],
				{ argv0: "agy", cwd: base, stdio: ["pipe", "ignore", "ignore"] },
			);
			holders.push(ordinary);
			const candidates = [first, second, ordinary.pid!];
			const bin = join(base, "bin");
			const calls = join(base, "calls");
			mkdirSync(bin);
			writeFileSync(calls, "");
			writeFileSync(
				join(bin, "lsof"),
				`#!/bin/sh\necho "$*" >> "${calls}"\nexec "${Bun.which("lsof")}" "$@"\n`,
				{ mode: 0o755 },
			);
			process.env.PATH = `${bin}${delimiter}${path}`;
			expect(
				await Promise.all(candidates.map((p) => nativeAntigravityPid(p))),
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
							.filter((r) => r.harness === harness)
							.map((r) => r.sessionId)
							.sort(),
					).toEqual(
						[
							String(instance === left ? first : second),
							String(ordinary.pid!),
						].sort(),
					);
				}
			}
			// Three scans of the same processes read their sockets once.
			expect(
				readFileSync(calls, "utf8")
					.split("\n")
					.filter((line) => line.includes(" -U ")).length,
			).toBe(2);
		} finally {
			process.env.PATH = path;
			const closed = holders.map((c) =>
				c.exitCode === null ? once(c, "exit") : Promise.resolve(),
			);
			for (const c of holders) c.stdin?.end();
			await Promise.all(closed);
			await service.stop();
			store.close();
			rmSync(base, { recursive: true, force: true });
		}
	},
	20000,
);
