import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
	type ChildProcess,
	execFileSync,
	spawn,
	spawnSync,
} from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { socketPathFor } from "../src/paths.ts";
import { readFrames, writeFrame } from "../src/rpc.ts";
import { until as baseUntil, builtCli, childEnv } from "./helpers.ts";

const cli = join(import.meta.dir, "..", "dist", "cli.js"),
	node = execFileSync("node", ["-p", "process.execPath"], {
		encoding: "utf8",
	}).trim(),
	uid = process.getuid?.() ?? 0,
	children: ChildProcess[] = [],
	sandboxes: string[] = [];

beforeAll(() => builtCli());
afterEach(async () => {
	await Promise.all(
		children.splice(0).map(async (c) => {
			if (!c.pid || c.exitCode !== null || c.signalCode !== null) return;
			const exited = once(c, "exit");
			c.kill("SIGKILL");
			await exited;
		}),
	);
	for (const d of sandboxes.splice(0))
		rmSync(d, { recursive: true, force: true });
});

function sandbox(stubExit = 0) {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-handoff-")),
		bin = join(dir, "bin"),
		log = join(dir, "stub.log"),
		home = join(dir, "home"),
		state = join(dir, "state");
	sandboxes.push(dir);
	mkdirSync(bin);
	mkdirSync(home);
	mkdirSync(state, { mode: 0o700 });
	if (process.platform === "win32") {
		const stub = join(bin, "schtasks.cjs");
		writeFileSync(
			stub,
			`require("node:fs").appendFileSync(${JSON.stringify(log)}, "schtasks "+process.argv.slice(2).join(" ")+"\\n");process.exit(${stubExit});`,
		);
		writeFileSync(
			join(bin, "schtasks.cmd"),
			`@echo off\r\n"${node}" "${stub}" %*\r\n`,
		);
	} else {
		for (const name of ["launchctl", "systemctl"]) {
			writeFileSync(
				join(bin, name),
				`#!/bin/sh\necho "${name} $*" >> "${log}"\nexit ${stubExit}\n`,
			);
			chmodSync(join(bin, name), 0o755);
		}
	}
	return {
		dir,
		home,
		state,
		socket: socketPathFor(state),
		env: childEnv(
			{
				HOME: home,
				PULSAR_HOME: state,
				PULSAR_INSTALL_ROOT: join(dir, "install"),
				PULSAR_NO_MESH: "1",
				PULSAR_NO_SCAN: "1",
			},
			[bin],
		),
		stubLog: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
	};
}

const cliRun = (env: Record<string, string>, args: string[]) => {
	const r = spawnSync(node, [cli, ...args], {
		encoding: "utf8",
		env,
		timeout: 20_000,
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
async function until<T>(
	fn: () => T | null | Promise<T | null>,
	ms = 25_000,
): Promise<T> {
	let result: T | null = null;
	await baseUntil(
		async () => {
			result = await fn();
			return Boolean(result);
		},
		ms,
		100,
	);
	return result!;
}
const socketPid = (path: string) =>
	new Promise<number | null>((resolve) => {
		const s = connect(path),
			done = (pid: number | null) => {
				s.destroy();
				resolve(pid);
			};
		s.setTimeout(500, () => done(null));
		s.once("error", () => done(null));
		s.once("close", () => resolve(null));
		s.once("connect", () => writeFrame(s, { id: 1, method: "status" }));
		readFrames(s, (f) => {
			if ("result" in f && f.id === 1) {
				const pid = (f.result as { pid?: number })?.pid;
				done(typeof pid === "number" ? pid : null);
			}
		});
	});

function writeRecord(s: ReturnType<typeof sandbox>) {
	const [kind, file] =
		process.platform === "darwin"
			? [
					"launchd",
					join(
						s.home,
						"Library",
						"LaunchAgents",
						"io.github.yocontra.pulsar.plist",
					),
				]
			: process.platform === "win32"
				? ["schtasks", join(s.state, "service.vbs")]
				: [
						"systemd",
						join(s.home, ".config", "systemd", "user", "pulsar.service"),
					];
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, "stub");
	writeFileSync(join(s.state, "service.json"), JSON.stringify({ kind, file }));
	return file;
}

async function startService(s: ReturnType<typeof sandbox>, ms: number) {
	const svc = spawn(node, [cli, "daemon", "--service"], {
		env: s.env,
		stdio: ["ignore", "ignore", "pipe"],
	});
	children.push(svc);
	let stderr = "";
	svc.stderr.on("data", (c) => {
		stderr = (stderr + c).slice(-4000);
	});
	await until(async () => {
		if (svc.exitCode !== null || svc.signalCode !== null)
			throw Error(
				`service exited: ${svc.exitCode ?? svc.signalCode}\n${stderr}`,
			);
		return (await socketPid(s.socket)) === svc.pid ? true : null;
	}, ms);
	return svc;
}

describe("service hand-off", () => {
	test("service takes socket from on-demand daemon and refuses stop", async () => {
		const s = sandbox(),
			ondemand = spawn(node, [cli, "daemon"], { env: s.env, stdio: "ignore" });
		children.push(ondemand);
		expect(await until(() => socketPid(s.socket))).toBe(ondemand.pid!);
		const svc = await startService(s, 40_000);
		await until(() => (ondemand.exitCode !== null ? true : null));
		expect(ondemand.exitCode).toBe(0);
		const stop = cliRun(s.env, ["stop"]);
		expect([
			stop.code,
			stop.out.includes("runs as a service"),
			await socketPid(s.socket),
		]).toEqual([1, true, svc.pid!]);
	}, 60_000);

	test("service keeps retrying while Tailscale is down", async () => {
		const s = sandbox();
		writeFileSync(
			join(s.dir, "bin", "tailscale"),
			`#!${node}\nconsole.error("failed to connect to local Tailscale service");\nprocess.exit(1);\n`,
		);
		chmodSync(join(s.dir, "bin", "tailscale"), 0o755);
		const env = { ...s.env, PULSAR_REMOTE: "1", PULSAR_HTTP_PORT: "47337" },
			d = spawn(node, [cli, "daemon", "--service"], { env, stdio: "ignore" });
		children.push(d);
		const st = await until(() => {
			try {
				const parsed = JSON.parse(cliRun(env, ["status"]).out);
				return parsed.app?.state === "retrying" ? parsed : null;
			} catch {
				return null;
			}
		});
		expect([
			st.pid,
			st.service,
			st.app.tailscale,
			st.app.error.includes("failed to connect to local Tailscale service"),
		]).toEqual([d.pid!, true, true, true]);
		const log = join(s.state, "daemon.log");
		await until(
			() =>
				existsSync(log) &&
				readFileSync(log, "utf8").includes("(retrying in 5 s)"),
		);
		expect(d.exitCode).toBeNull();
	}, 45_000);

	test("service record defer & setup --uninstall", async () => {
		const defer = sandbox();
		writeRecord(defer);
		expect(cliRun(defer.env, ["daemon"]).code).toBe(0);
		expect(defer.stubLog()).toContain(
			process.platform === "darwin"
				? `launchctl kickstart gui/${uid}/io.github.yocontra.pulsar`
				: process.platform === "win32"
					? "schtasks /Run /TN Pulsar"
					: "systemctl --user start pulsar.service",
		);
		expect(existsSync(defer.socket)).toBe(false);

		const un = sandbox(),
			f2 = writeRecord(un),
			r = cliRun(un.env, ["setup", "--uninstall", "--yes"]);
		expect([
			r.code,
			r.out.includes("stop and remove the background service"),
			existsSync(f2),
		]).toEqual([0, true, false]);
	}, 45_000);
});
