import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DaemonLock } from "../src/daemon-lock.ts";
import { socketFileBase, socketPathFor } from "../src/paths.ts";
import { processStart } from "../src/processes.ts";
import { builtCli, childEnv } from "./helpers.ts";

const node = execFileSync("node", ["-p", "process.execPath"], {
	encoding: "utf8",
}).trim();
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterAll(async () => {
	for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
	await Promise.all(
		children.map((c) =>
			c.exitCode !== null || c.signalCode !== null
				? Promise.resolve()
				: new Promise<void>((r) => c.once("exit", () => r())),
		),
	);
	for (const d of dirs)
		rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function sandbox() {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-lock-"));
	dirs.push(dir);
	const home = join(dir, "home");
	const state = join(dir, "state");
	mkdirSync(home);
	mkdirSync(state, { mode: 0o700 });
	return {
		state,
		env: childEnv({
			HOME: home,
			PULSAR_HOME: state,
			PULSAR_INSTALL_ROOT: join(dir, "install"),
			PULSAR_NO_MESH: "1",
			PULSAR_NO_SCAN: "1",
		}),
	};
}
function seedLock(state: string, content: string) {
	const path = socketPathFor(state);
	const lockFile = `${socketFileBase(path)}.lock`;
	mkdirSync(dirname(lockFile), { recursive: true });
	writeFileSync(lockFile, content);
	return { path, lockFile, lock: new DaemonLock(path) };
}
function startDaemon(env: Record<string, string>) {
	const child = spawn(node, [builtCli(), "daemon"], { env, stdio: "ignore" });
	children.push(child);
	return {
		child,
		exited: new Promise<number | null>((r) => child.once("exit", r)),
	};
}
const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
async function until(check: () => boolean | Promise<boolean>, ms: number) {
	const end = Date.now() + ms;
	while (Date.now() < end && !(await check()))
		await new Promise((r) => setTimeout(r, 50));
	return check();
}
function socketPid(state: string): Promise<number | null> {
	return new Promise((resolve) => {
		const s = connect(socketPathFor(state));
		let buf = "";
		s.setEncoding("utf8");
		s.on("error", () => resolve(null));
		s.on("data", (d: string) => {
			buf += d;
			const line = buf.split("\n").find((l) => l.includes('"id":2'));
			if (!line) return;
			s.destroy();
			resolve((JSON.parse(line) as { result: { pid: number } }).result.pid);
		});
		s.on("connect", () =>
			s.write(
				`${JSON.stringify({ id: 1, method: "hello", params: { protocol: 1, registration: { role: "cli" } } })}\n${JSON.stringify({ id: 2, method: "status" })}\n`,
			),
		);
		setTimeout(() => resolve(null), 3000);
	});
}
const answers = (state: string, pid: number) =>
	until(async () => (await socketPid(state)) === pid, 30_000);

describe("one daemon per state folder", () => {
	test("six concurrent starts leave one daemon and the rest exit 0", async () => {
		const { state, env } = sandbox();
		const runs = Array.from({ length: 6 }, () => startDaemon(env));
		await until(() => runs.filter((r) => alive(r.child)).length <= 1, 40_000);
		const left = runs.filter((r) => alive(r.child));
		expect(left).toHaveLength(1);
		const winner = left[0]!.child.pid!;
		expect(await answers(state, winner)).toBe(true);
		for (const r of runs.filter((r) => r.child.pid !== winner))
			expect(await r.exited).toBe(0);
		expect(await new DaemonLock(socketPathFor(state)).holder()).toBe(winner);
		left[0]!.child.kill("SIGTERM");
		expect(await left[0]!.exited).toBe(process.platform === "win32" ? null : 0);
	}, 90_000);

	test.skipIf(process.platform === "win32")(
		"SIGTERM while plugins start still stops cleanly",
		async () => {
			const { state, env } = sandbox();
			const plugin = join(state, "slow-plugin");
			const marker = join(state, "plugin-starting");
			mkdirSync(plugin);
			writeFileSync(
				join(plugin, "package.json"),
				JSON.stringify({
					name: "slow",
					version: "1.0.0",
					type: "module",
					main: "index.js",
				}),
			);
			writeFileSync(
				join(plugin, "index.js"),
				`import { writeFileSync } from "node:fs";
export default {
	id: "slow",
	async daemon() {
		writeFileSync(${JSON.stringify(marker)}, "");
		await new Promise((r) => setTimeout(r, 1500));
	},
};
`,
			);
			writeFileSync(
				join(state, "plugins.json"),
				JSON.stringify({
					version: 1,
					plugins: { slow: { source: "local", path: plugin, enabled: true } },
				}),
			);
			const run = startDaemon(env);
			expect(await until(() => existsSync(marker), 30_000)).toBe(true);
			run.child.kill("SIGTERM");
			expect(await run.exited).toBe(0);
			expect(existsSync(socketPathFor(state))).toBe(false);
			expect(await new DaemonLock(socketPathFor(state)).holder()).toBeNull();
		},
		60_000,
	);

	test.skipIf(process.platform === "win32")(
		"SIGTERM keeps replacement socket",
		async () => {
			const s2 = sandbox();
			const old = startDaemon(s2.env);
			expect(await answers(s2.state, old.child.pid!)).toBe(true);
			const path = socketPathFor(s2.state);
			const replacement = createServer((socket) => socket.end("replacement"));
			old.child.kill("SIGSTOP");
			try {
				unlinkSync(path);
				const ready = once(replacement, "listening");
				replacement.listen(path);
				await ready;
				old.child.kill("SIGTERM");
			} finally {
				old.child.kill("SIGCONT");
			}
			try {
				expect(await old.exited).toBe(0);
				const socket = connect(path);
				try {
					const [msg] = await once(socket, "data");
					expect(msg.toString()).toBe("replacement");
				} finally {
					socket.destroy();
				}
			} finally {
				await new Promise<void>((r) => replacement.close(() => r()));
			}
		},
		90_000,
	);

	test("lock lifecycle handles dead, live, concurrent-race, TZ/locale & reused PIDs", async () => {
		const { state } = sandbox();
		const { path, lockFile, lock } = seedLock(state, "999999\n");
		expect([await lock.acquire(), await lock.holder()]).toEqual([
			true,
			process.pid,
		]);
		const other = new DaemonLock(path);
		const birth = (await processStart(process.ppid)) ?? "";
		writeFileSync(lockFile, `${process.ppid}\n${birth}\n`);
		expect(await other.acquire()).toBe(false);
		await lock.release();

		const r = seedLock(sandbox().state, "999999\n");
		const winner = `${process.ppid}\n${birth}\n`;
		const self = r.lock as unknown as {
			live: (h: { pid: number; start: string | null }) => Promise<boolean>;
		};
		const realLive = self.live.bind(r.lock);
		self.live = async (held) => {
			if (held.pid === 999999) writeFileSync(r.lockFile, winner);
			return realLive(held);
		};
		expect([await r.lock.acquire(), readFileSync(r.lockFile, "utf8")]).toEqual([
			false,
			winner,
		]);

		const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
		try {
			process.env.TZ = "America/Denver";
			process.env.LC_ALL = "fr_FR.UTF-8";
			const a = await processStart(process.ppid);
			process.env.TZ = "UTC";
			process.env.LC_ALL = "C";
			expect(await processStart(process.ppid)).toBe(a);
		} finally {
			for (const [k, v] of Object.entries(saved))
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
		}

		const reuse = seedLock(
			sandbox().state,
			`${process.ppid}\nThu Jan  1 00:00:00 1970\n`,
		);
		expect(await reuse.lock.acquire()).toBe(true);
		expect(readFileSync(reuse.lockFile, "utf8").split("\n")[1]).toBe(
			(await processStart(process.pid)) ?? "",
		);
		await reuse.lock.release();
	});
});
