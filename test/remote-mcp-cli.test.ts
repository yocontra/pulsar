import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { utimesSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeTarget } from "../src/cli/remote-mcp.ts";
import { DaemonLock } from "../src/daemon-lock.ts";
import { socketFileBase, socketPathFor } from "../src/paths.ts";
import { childEnv, until, withTempDir } from "./helpers.ts";

test("enable without flags keeps the saved port and public URL", () => {
	const own = { port: 9000, publicUrl: "https://mcp.example.com" };
	const ts = "studio.tail1.ts.net";
	expect(bridgeTarget({}, own, ts)).toEqual({ ...own, ownProxy: true });
	expect(bridgeTarget({ port: 9001 }, own, ts).port).toBe(9001);
	// A Tailscale name can change, so the current one wins over a saved one.
	expect(
		bridgeTarget({}, { publicUrl: "https://old.tail1.ts.net" }, ts),
	).toEqual({ port: 7338, publicUrl: `https://${ts}`, ownProxy: false });
	expect(
		bridgeTarget({}, { publicUrl: "https://old.tail1.ts.net" }, null).publicUrl,
	).toBe("https://old.tail1.ts.net");
	expect(bridgeTarget({ publicUrl: `https://${ts}` }, own, ts).ownProxy).toBe(
		false,
	);
	expect(bridgeTarget({}, undefined, null)).toEqual({
		port: 7338,
		ownProxy: false,
	});
});

async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const { port } = s.address() as AddressInfo;
	await new Promise((r) => s.close(r));
	return port;
}

// A fake HOME and state folder, no service, and never a Funnel change.
test(
	"enable and disable replace a daemon that is not a service",
	() =>
		withTempDir("pulsar-rmcp-cli-", async (home) => {
			const state = join(home, "state");
			const env = childEnv({
				HOME: home,
				PULSAR_HOME: state,
				PULSAR_INSTALL_ROOT: join(home, "install"),
				PULSAR_NO_SCAN: "1",
				PULSAR_HTTP_PORT: String(await freePort()),
			});
			const port = await freePort();
			const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
			const run = (...args: string[]) =>
				new Promise<string>((resolve) => {
					const child = spawn(process.execPath, [cli, ...args], {
						env,
						cwd: home,
						stdio: ["ignore", "pipe", "pipe"],
					});
					let out = "";
					for (const s of [child.stdout, child.stderr])
						s.on("data", (c) => {
							out += String(c);
						});
					// The daemon is a child of this command and can hold its pipes.
					child.once("exit", () => setTimeout(() => resolve(out), 100));
				});
			const pid = () => new DaemonLock(socketPathFor(state)).holder();
			const health = () =>
				fetch(`http://127.0.0.1:${port}/health`).then(
					(r) => r.ok,
					() => false,
				);
			try {
				await run("list");
				const first = await pid();
				expect(first).toBeGreaterThan(0);

				const on = await run(
					"remote-mcp",
					"enable",
					"--no-funnel",
					"--no-open",
					"--port",
					String(port),
				);
				expect(on).toContain("Bridge listening");
				const second = await pid();
				expect(second).not.toBe(first);
				expect(await health()).toBe(true);

				const kept = await run(
					"remote-mcp",
					"disable",
					"--no-funnel",
					"--no-restart",
				);
				expect(kept).toContain("until the daemon restarts");
				expect(await health()).toBe(true);

				// `enable` above covers a restart in the gap between two starts.
				utimesSync(`${socketFileBase(socketPathFor(state))}.spawn`, 0, 0);
				const off = await run("remote-mcp", "disable", "--no-funnel");
				expect(off).toContain("Restarted the daemon");
				expect(await health()).toBe(false);
				expect(await pid()).not.toBe(second);
			} finally {
				const last = await pid();
				if (last) {
					try {
						process.kill(last);
					} catch {}
					await until(async () => (await pid()) === null, 15_000).catch(
						() => {},
					);
				}
			}
		}),
	180_000,
);
