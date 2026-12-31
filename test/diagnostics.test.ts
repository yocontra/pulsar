import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
	Checks,
	checkLine,
	cleanLocalDiagnostics,
	redact,
	redactReport,
} from "../src/diagnostics/checks.ts";
import {
	FRESH_MS,
	LocalDiagnosticsRunner,
	MIN_FRESH_MS,
	parseDoctorOutput,
} from "../src/diagnostics/local.ts";
import {
	diagnosticsList,
	machineDiagnostics,
} from "../src/diagnostics/pool.ts";
import { RemoteDiagnostics } from "../src/federation/diagnostics.ts";
import type { Federation } from "../src/federation/index.ts";
import type { LocalDiagnostics } from "../src/http/wire.ts";
import { RpcError } from "../src/rpc.ts";
import type { Principal } from "../src/service/caller.ts";
import {
	commandPath,
	detectHarnesses,
	missingHookBins,
	parseBinLines,
	parseVersion,
} from "../src/setup/doctor.ts";
import { which } from "../src/setup-kit/files.ts";
import { shimStatus, writeShim } from "../src/setup-kit/shim.ts";
import { VERSION } from "../src/version.ts";
import { versionSkew } from "../src/version-skew.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const HOME = "/Users/alice",
	j = (...parts: string[]) => parts.join(""),
	OPERATOR = { kind: "human", login: "me@example.com" } as Principal,
	report = (o: Partial<LocalDiagnostics> = {}): LocalDiagnostics => ({
		version: "2.0.0",
		platform: "darwin",
		uptimeS: 10,
		agents: 1,
		eventLoop: null,
		checks: [],
		facts: { tailscale: null, certDays: null, harnesses: [] },
		checkedAt: 1,
		...o,
	});

describe("structured checks & doctor parsing", () => {
	test("collector formatting, versions, login PATH, shims, harnesses & doctor JSON", () => {
		const printed: string[] = [],
			c = new Checks((x) => printed.push(checkLine(x)));
		c.ok("daemon 2.0.0 running");
		c.group = "mesh";
		c.bad("no cert", "run `pulsar mesh on`");
		expect([c.problems, printed]).toEqual([
			1,
			["✓ daemon 2.0.0 running", "✗ no cert: run `pulsar mesh on`"],
		]);
		const parsed = parseBinLines(
			"\x1b]7;file://h\x07hi\nPULSAR_BIN:claude:/Users/a/.local/bin/claude\nPULSAR_BIN:pi:rel\nPULSAR_PATH:/Users/a/bin:/usr/bin\n",
		);
		expect([
			parseVersion("2.1.328 (Claude Code)\n"),
			[...parsed.bins],
			parsed.path,
			parseDoctorOutput('boot\n{"version":"2.0.0","checks":[]}\n'),
			parseDoctorOutput("no json\n{broken"),
		]).toEqual([
			"2.1.328",
			[["claude", "/Users/a/.local/bin/claude"]],
			"/Users/a/bin:/usr/bin",
			{ version: "2.0.0", checks: [] },
			null,
		]);

		withTempDir("pulsar-diag-", (dir) => {
			const [node, cli] = [join(dir, "node"), join(dir, "cli.js")];
			writeFileSync(node, "");
			writeFileSync(cli, "");
			writeShim(node, cli, dir);
			const bin = join(dir, ".local", "bin"),
				svcPath = ["/usr/bin", "/bin"].join(delimiter),
				shPath = [bin, "/usr/bin", "/bin"].join(delimiter);
			expect(shimStatus(dir, svcPath)).toMatchObject({
				ok: false,
				message: expect.stringContaining("is not on PATH here"),
			});
			expect([
				shimStatus(dir, shPath).ok,
				commandPath(true, shPath, svcPath),
				commandPath(true, null, svcPath),
			]).toEqual([true, shPath, null]);

			mkdirSync(bin, { recursive: true });
			writeFileSync(join(bin, "fakeharness"), "#!/bin/sh\n", { mode: 0o755 });
			withEnv({ PATH: svcPath }, () => {
				const clients = [
					{
						id: "fakeharness",
						detect: (p?: string) => !!which("fakeharness", p),
					},
				];
				expect([
					detectHarnesses(clients, true, shPath),
					detectHarnesses(clients, true, null),
				]).toEqual([
					{ detected: clients, partial: false },
					{ detected: [], partial: true },
				]);
			});
		});
	});
});

describe("redaction", () => {
	test("redacts home paths, credentials & reports idempotently", () => {
		const tsKey = ["tskey", "auth", j("kXXXX", "CNTRL"), "0".repeat(16)].join(
				"-",
			),
			antKey = j("sk", "-ant-api03-", "X".repeat(24)),
			planted = [
				`daemon: ${tsKey}`,
				"https://user:pa55phrase@example.com/x",
				"Authorization: Bearer abc.def.ghi",
				"token=s3cr3tvalue&next=1",
				`key ${antKey}`,
			],
			out = planted.map((s) => redact(s, HOME)).join("\n");
		for (const s of [
			tsKey.slice(11),
			"pa55phrase",
			"abc.def.ghi",
			"s3cr3tvalue",
			antKey.slice(0, 12),
		])
			expect(out).not.toContain(s);
		expect([
			redact("file /Users/alice/x and /home/bob/.local/bin", HOME),
			out.includes("[redacted]"),
			planted.map((x) => redact(redact(x, HOME), HOME)).join("\n") === out,
			redact("/usr/local/lib/node_modules/pulsar/dist/cli.js", HOME),
		]).toEqual([
			"file ~/x and ~/.local/bin",
			true,
			true,
			"/usr/local/lib/node_modules/pulsar/dist/cli.js",
		]);
		expect(
			redactReport(
				report({
					checks: [
						{
							group: "daemon",
							level: "bad",
							text: "daemon: /Users/alice/x token=abc123",
							fix: "chmod 600 /Users/alice/.ssh/id",
						},
					],
				}),
				HOME,
			).checks[0],
		).toEqual({
			group: "daemon",
			level: "bad",
			text: "Daemon: ~/x token=[redacted].",
			fix: "Run `chmod 600 ~/.ssh/id`.",
		});
	});
});

describe("clean reports, version skew & daemon runner", () => {
	test("validates/bounds remote reports and computes version skew", () => {
		const r = cleanLocalDiagnostics({
			version: "2.0.0",
			platform: "darwin",
			uptimeS: -5,
			agents: "3",
			eventLoop: { p99: 12, max: 40, stalls: 1 },
			checks: [
				{ group: "mesh", level: "bad", text: "x\u202Ey", fix: "do it" },
				{ group: "mesh", level: "fatal", text: "dropped" },
				{ level: "ok", text: "z".repeat(900) },
				"junk",
			],
			facts: {
				tailscale: { state: "running", version: 1, magicDns: "yes" },
				certDays: "12",
				harnesses: [{ id: "claude", version: "2.1.0", configured: true }, {}],
			},
			checkedAt: 5,
		});
		expect(r).toMatchObject({
			uptimeS: 0,
			agents: 3,
			facts: {
				tailscale: {
					state: "running",
					version: null,
					dnsName: null,
					magicDns: null,
				},
				certDays: 12,
				harnesses: [
					{ id: "claude", label: "claude", version: "2.1.0", configured: true },
				],
			},
		});
		expect([
			r!.checks.map((c) => [c.group, c.level, c.text.length]),
			cleanLocalDiagnostics({ checks: [] }),
			cleanLocalDiagnostics("nope"),
		]).toEqual([
			[
				["mesh", "bad", 3],
				["other", "ok", 500],
			],
			null,
			null,
		]);
		const skew = versionSkew([
			{ name: "studio", version: "2.1.0" },
			{ name: "mbp", version: "2.0.3" },
			{ name: "box", version: null },
		]);
		expect([skew.newest, [...skew.upgrade]]).toEqual([
			"2.1.0",
			[["mbp", "upgrade pulsar on mbp (2.0.3; newest is 2.1.0)"]],
		]);
	});

	test("runner deduplicates, caches, throttles failures & rejects bad stdout", async () => {
		let runs = 0,
			release = () => {},
			now = 1_000_000;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const r1 = new LocalDiagnosticsRunner({
			doctor: async () => {
				runs++;
				await gate;
				return {
					stdout: JSON.stringify({
						version: "9.9.9",
						checks: [
							{
								group: "daemon",
								level: "bad",
								text: `node binary ${HOME}/n is missing`,
								fix: "setup",
							},
						],
						facts: { tailscale: null, certDays: 30, harnesses: [] },
					}),
					error: "exit 1",
				};
			},
			daemon: () => ({ agents: 4, eventLoop: { p99: 3, max: 9, stalls: 0 } }),
			home: HOME,
			now: () => now,
			uptimeS: () => 61.4,
		});
		const a = r1.read(),
			b = r1.read(true);
		release();
		const [ra, rb] = await Promise.all([a, b]);
		expect([runs, ra === rb, ra.checks[0]!.text]).toEqual([
			1,
			true,
			"Node binary ~/n is missing.",
		]);
		expect(ra).toMatchObject({
			version: VERSION,
			uptimeS: 61,
			agents: 4,
			facts: { certDays: 30 },
			checkedAt: now,
		});
		now += 5000;
		await r1.read();
		expect(runs).toBe(1);
		now += MIN_FRESH_MS;
		await r1.read(true);
		expect(runs).toBe(2);

		runs = 0;
		now = 1_000_000;
		const rFail = new LocalDiagnosticsRunner({
			doctor: async () => {
				runs++;
				return {
					stdout: runs === 1 ? "Segmentation fault" : "",
					error: "boom",
				};
			},
			daemon: () => ({ agents: 0, eventLoop: null }),
			now: () => now,
		});
		await expect(rFail.read()).rejects.toThrow("doctor did not answer: boom");
		now += FRESH_MS + 1;
		await expect(rFail.read()).rejects.toThrow("boom");
		expect(runs).toBe(2);
	});
});

describe("the pool's reader", () => {
	function fakeFed(
		answer: (machineId: string) => Promise<Record<string, unknown>>,
	) {
		const machines = [
				{ machineId: "m-new", name: "studio", link: "tailnet", agents: 1 },
				{ machineId: "m-old", name: "mbp", link: "tailnet", agents: 0 },
				{
					machineId: "m-off",
					name: "box",
					link: "asleep",
					reason: "asleep 14m",
					agents: 0,
				},
			],
			hello: Record<string, string> = {
				"m-new": VERSION,
				"m-old": "1.9.0",
				"m-off": "2.0.0",
			},
			asked: unknown[] = [];
		return {
			fed: {
				machines: () => machines,
				state: {
					peers: new Map(
						machines.map((m) => [
							m.machineId,
							{ hello: { pulsarVersion: hello[m.machineId] } },
						]),
					),
				},
				act: async (address: string, action: unknown) => {
					asked.push([address, action]);
					return answer(address.slice(0, -1));
				},
			} as unknown as Federation,
			asked,
		};
	}

	test("lists skew/offline reasons, queries peer reports, handles timeouts & bad payloads", async () => {
		const { fed, asked } = fakeFed(async (id) => {
			if (id === "m-old")
				throw new RpcError("unsupported", "unknown action diag.read");
			return { ok: true, report: report({ version: VERSION }) };
		});
		const local = new LocalDiagnosticsRunner({
				doctor: async () => ({
					stdout: JSON.stringify({ version: VERSION, checks: [], facts: {} }),
					error: null,
				}),
				daemon: () => ({ agents: 0, eventLoop: null }),
			}),
			self = { id: "m-self", name: "laptop" },
			pool = new RemoteDiagnostics(fed);
		expect(
			diagnosticsList(self, pool).machines.map((m) => [
				m.name,
				m.pending,
				m.error,
			]),
		).toEqual([
			["laptop", true, null],
			["studio", true, null],
			["mbp", true, null],
			["box", false, "asleep 14m"],
		]);
		const one = (id: string) =>
			machineDiagnostics(self, local, pool, id, OPERATOR, true);
		const [mine, studio, mbp, box] = await Promise.all(
			["m-self", "m-new", "m-old", "m-off"].map(one),
		);
		expect(asked).toEqual([
			["m-new/", { op: "diag.read", fresh: true }],
			["m-old/", { op: "diag.read", fresh: true }],
		]);
		expect([mine, studio, mbp, box]).toMatchObject([
			{ self: true, version: VERSION, error: null },
			{ version: VERSION, upgrade: null },
			{
				report: null,
				version: "1.9.0",
				error: "upgrade pulsar on mbp to see its checks",
			},
			{ report: null, error: "asleep 14m", pending: false },
		]);
		await expect(one("m-nope")).rejects.toThrow("no such machine");

		const errFrom = async (fn: () => Promise<Record<string, unknown>>) =>
			(
				await new RemoteDiagnostics(fakeFed(fn).fed).one(
					"m-new",
					false,
					OPERATOR,
				)
			)?.error;
		expect([
			await errFrom(async () => {
				throw new RpcError(
					"unreachable",
					"The operation was aborted due to timeout",
				);
			}),
			await errFrom(async () => ({ ok: true, report: { checks: "x" } })),
		]).toEqual(["studio did not answer within 35 s", "sent no report"]);
	});
});

test("a hook command with a quote in its path is not reported as missing", () =>
	withTempDir("pulsar-hook-", async (dir) => {
		const home = join(dir, "it's here");
		mkdirSync(home);
		const bin = join(home, "node");
		writeFileSync(bin, "");
		const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
		const gone = join(home, "gone.js");
		expect(
			missingHookBins([
				`exec ${quote(bin)} ${quote(gone)} hook`,
				`${quote(bin)} hook`,
			]),
		).toEqual(process.platform === "win32" ? [] : [gone]);
	}));
