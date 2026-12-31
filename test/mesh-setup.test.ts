import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunResult, TailscaleRunner } from "../src/net/identity.ts";
import { meshOutro, runMeshSetup } from "../src/setup/mesh.ts";
import { meshChecks } from "../src/setup/mesh-doctor.ts";
import {
	type CommandResult,
	installService,
	LAUNCHD_LABEL,
	launchdPlist,
	plistArgs,
	readServiceRecord,
	removeService,
	type ServiceEnv,
	serviceNeedsRepair,
	serviceVariables,
} from "../src/setup/service.ts";
import { withEnv } from "./helpers.ts";

const OK: CommandResult = { ok: true, stdout: "", stderr: "" };
const FAIL: CommandResult = { ok: false, stdout: "", stderr: "not found" };
const DNS = "studio.tail1234.ts.net";
const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function fakeEnv(
	handler: (c: string, a: string[]) => CommandResult = () => OK,
) {
	const root = mkdtempSync(join(tmpdir(), "pulsar-mesh-"));
	roots.push(root);
	const env: ServiceEnv = {
		platform: "darwin",
		home: join(root, "home"),
		uid: 501,
		node: process.execPath,
		installDir: join(root, "install", "current"),
		stateDir: join(root, "state"),
		env: serviceVariables(
			{ PULSAR_HOME: join(root, "state"), HOME: "ignored" },
			process.execPath,
			"darwin",
		),
		run: async (cmd, args) => handler(cmd, args),
		wait: async () => {},
	};
	for (const d of [env.home, env.stateDir, join(env.installDir, "dist")])
		mkdirSync(d, { recursive: true });
	writeFileSync(join(env.installDir, "dist", "cli.js"), "");
	return { env, root };
}

const tsStatus = (over: Record<string, unknown> = {}) => ({
	Version: "1.104.7-tabc",
	BackendState: "Running",
	Self: {
		DNSName: `${DNS}.`,
		HostName: "studio",
		TailscaleIPs: ["100.101.102.103"],
		UserID: 7,
	},
	User: { "7": { LoginName: "me@example.com" } },
	CurrentTailnet: { MagicDNSEnabled: true },
	CertDomains: [DNS],
	Peer: {
		a: {
			DNSName: "laptop.tail1234.ts.net.",
			OS: "macOS",
			Online: true,
			UserID: 7,
		},
	},
	...over,
});

function fakeTs(states: Array<RunResult | Record<string, unknown>>) {
	const calls: string[][] = [];
	let i = 0;
	return {
		calls,
		run: (async (args: string[]) => {
			calls.push(args);
			if (args[0] === "cert") {
				writeFileSync(args[2]!, "CERT");
				writeFileSync(args[4]!, "KEY", { mode: 0o644 });
				return OK;
			}
			if (args[0] === "debug") return { ok: false, stdout: "", stderr: "" };
			const s = states[Math.min(i++, states.length - 1)]!;
			return "ok" in s && typeof s.ok === "boolean"
				? (s as RunResult)
				: { ok: true, stdout: JSON.stringify(s), stderr: "" };
		}) as TailscaleRunner,
	};
}

const helloFetch = (async (url: string | URL | Request) => {
	const u = String(url);
	if (u.startsWith("https://laptop."))
		return new Response(
			JSON.stringify({
				fedProtocol: [1, 1],
				features: [],
				pulsarVersion: "2.0.0",
				machineId: "m-laptop",
				name: "laptop",
				port: 7337,
			}),
		);
	if (u.startsWith(`https://${DNS}:`))
		return new Response(
			JSON.stringify({ version: "2.0.0", machine: "studio" }),
		);
	throw new Error("unreachable");
}) as typeof fetch;

function meshDeps(ts: TailscaleRunner, enters: boolean[] = []) {
	const { env, root } = fakeEnv((cmd, args) =>
		cmd === "launchctl" && args[0] === "print" ? FAIL : OK,
	);
	const lines: string[] = [];
	let remote = false;
	return {
		lines,
		remote: () => remote,
		deps: {
			tailscale: ts,
			run: env.run,
			fetch: helloFetch,
			service: env,
			port: 7337,
			log: (l: string) => lines.push(l),
			waitEnter: async () => enters.shift() ?? false,
			enableRemote: () => {
				remote = true;
			},
			certDir: join(root, "tls"),
		},
	};
}

describe("service files, mesh on, doctor & Headscale", () => {
	test("launchd install, repair & remove", async () => {
		let [loaded, state] = [false, "running" as "running" | "waiting"];
		const { env } = fakeEnv((cmd, args) => {
			if (cmd !== "launchctl") return OK;
			if (args[0] === "print")
				return loaded
					? { ok: true, stdout: `\tstate = ${state}\n\tpid = 42\n`, stderr: "" }
					: FAIL;
			if (args[0] === "bootstrap") loaded = true;
			if (args[0] === "bootout") loaded = false;
			return OK;
		});
		const plist = launchdPlist(env);
		expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
		expect(plist).not.toContain("ignored");
		expect(plist).toMatch(
			/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/,
		);
		expect(plistArgs(plist)).toEqual([
			process.execPath,
			join(env.installDir, "dist", "cli.js"),
			"daemon",
			"--service",
		]);
		const first = await installService(env);
		expect(first.change).toBe("installed");
		expect(readServiceRecord(env.stateDir)?.kind).toBe("launchd");
		state = "waiting";
		expect(await serviceNeedsRepair(env)).toBe("stopped");
		state = "running";
		writeFileSync(
			first.file,
			plist.replace(
				/\t<key>ProcessType<\/key>\s*<string>Interactive<\/string>\n/,
				"",
			),
		);
		expect(await serviceNeedsRepair(env)).toBe("outdated");
		expect((await installService(env)).change).toBe("updated");
		expect(readFileSync(first.file, "utf8")).toBe(plist);
		env.node = "/usr/local/bin/node";
		expect(await serviceNeedsRepair(env)).toBe("outdated");
		expect((await installService(env)).change).toBe("updated");
		await removeService(env);
		expect(existsSync(first.file)).toBe(false);
	});

	test("setup errors, login/cert, outro, doctor & Headscale", async () => {
		const mErr = meshDeps(
			fakeTs([
				{ ok: false, stdout: "", stderr: "not installed", missing: true },
			]).run,
		);
		expect((await runMeshSetup(mErr.deps)).ok).toBe(false);
		expect(mErr.lines.join("\n")).toContain("Tailscale is not installed");

		const { run, calls } = fakeTs([
			{ BackendState: "NeedsLogin" },
			tsStatus({ CertDomains: null }),
			tsStatus(),
		]);
		const m = meshDeps(run, [true, true]);
		const r = await runMeshSetup(m.deps);
		expect([r.ok, r.url, m.remote()]).toEqual([
			true,
			`https://${DNS}:7337/`,
			true,
		]);
		expect(calls.filter((c) => c[0] === "cert")).toHaveLength(1);
		if (process.platform !== "win32")
			expect(statSync(join(m.deps.certDir, `${DNS}.key`)).mode & 0o777).toBe(
				0o600,
			);
		const end: string[] = [];
		await meshOutro(r.url!, (l) => end.push(l));
		expect(end.join("\n")).toContain(`Open the app: https://${DNS}:7337/`);

		const doctor = async (opts: {
			ts?: RunResult | Record<string, unknown>;
			lsof?: string;
			running?: boolean;
		}) => {
			const { env, root } = fakeEnv((cmd, args) =>
				cmd === "lsof"
					? { ok: !!opts.lsof, stdout: opts.lsof ?? "", stderr: "" }
					: cmd === "launchctl" && args[0] === "print" && opts.running === false
						? {
								...FAIL,
								stderr:
									'Could not find service "io.github.yocontra.pulsar" in domain for user gui: 501',
							}
						: {
								ok: true,
								stdout: "\tstate = running\n\tpid = 777\n",
								stderr: "",
							},
			);
			await installService(env);
			const lines: string[] = [];
			await meshChecks(
				{
					tailscale: fakeTs([opts.ts ?? tsStatus()]).run,
					run: env.run,
					fetch: helloFetch,
					service: env,
					remoteOn: true,
					port: 7337,
					certDir: join(root, "tls"),
				},
				{
					ok: (msg) => lines.push(`✓ ${msg}`),
					bad: (msg, f) => lines.push(`✗ ${f ? `${msg}: ${f}` : msg}`),
					note: (msg, f) => lines.push(`· ${f ? `${msg}: ${f}` : msg}`),
				},
			);
			return lines.join("\n");
		};
		expect(await doctor({ lsof: "p1\nn100.101.102.103:7337\n" })).toContain(
			`✓ Tailscale 1.104.7: ${DNS} (me@example.com), control server tailscale.com`,
		);
		const probs = await doctor({
			ts: tsStatus({ CertDomains: [] }),
			running: false,
			lsof: "p1\nn*:7337\n",
		});
		expect(probs).toContain("✗ port 7337 listens outside Tailscale: *");
		expect(probs).toContain("✗ background service not loaded");

		const HS = "studio.mesh.corp.example";
		const FIX = join(import.meta.dir, "fixtures", "headscale");
		const NOW = Date.parse("2027-01-15T00:00:00Z");
		const hsStatus = (dns = HS) =>
			tsStatus({
				Self: {
					DNSName: `${dns}.`,
					HostName: "studio",
					TailscaleIPs: ["100.64.0.1"],
					UserID: 1,
				},
				User: { "1": { LoginName: "ada" } },
				MagicDNSSuffix: "mesh.corp.example",
				CertDomains: null,
				Peer: {},
			});
		const dir = mkdtempSync(join(tmpdir(), "pulsar-hs-setup-"));
		roots.push(dir);
		const key = join(dir, "node.key");
		writeFileSync(key, readFileSync(join(FIX, "node.key")), { mode: 0o600 });
		const tls = { cert: join(FIX, "node.crt"), key, ca: join(FIX, "root.crt") };
		const [saved, rps]: [unknown[], string[]] = [[], []];
		const r2 = await runMeshSetup({
			...meshDeps(fakeTs([hsStatus()]).run).deps,
			tls,
			saveTls: (t) => saved.push(t),
			rpId: "corp.example",
			saveRpId: (rp) => rps.push(rp),
			now: NOW,
			appWaitTries: 1,
		});
		expect([r2.ok, r2.url, saved, rps]).toEqual([
			true,
			`https://${HS}:7337/`,
			[tls],
			["corp.example"],
		]);
		expect(
			(
				await runMeshSetup({
					...meshDeps(fakeTs([hsStatus("other.mesh.corp.example")]).run).deps,
					tls: { cert: join(FIX, "node.crt"), key: join(FIX, "node.key") },
					now: NOW,
				})
			).ok,
		).toBe(false);
	});
});

test("mesh setup lists an allowed tagged device with its Pulsar version", async () => {
	const home = mkdtempSync(join(tmpdir(), "pulsar-mesh-allow-"));
	await withEnv({ PULSAR_HOME: home }, async () => {
		try {
			const status = () =>
				tsStatus({
					Peer: {
						a: {
							DNSName: "laptop.tail1234.ts.net.",
							Online: true,
							UserID: 9,
							Tags: ["tag:ci"],
						},
					},
				});
			const before = meshDeps(fakeTs([status()]).run);
			await runMeshSetup(before.deps);
			expect(before.lines.join("\n")).toContain("pulsar mesh allow laptop");

			writeFileSync(
				join(home, "pool.json"),
				JSON.stringify({ allow: ["laptop"] }),
			);
			const after = meshDeps(fakeTs([status()]).run);
			await runMeshSetup(after.deps);
			const text = after.lines.join("\n");
			expect(text).not.toContain("pulsar mesh allow");
			expect(text).toContain("laptop");
			expect(text).toContain("2.0.0");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
