import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
	Checks,
	checkLine,
	cleanLocalDiagnostics,
	redact,
	redactReport,
	versionSkew,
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
	parseBinLines,
	parseVersion,
} from "../src/setup/doctor.ts";
import { which } from "../src/setup/files.ts";
import { shimStatus, writeShim } from "../src/setup/shim.ts";
import { VERSION } from "../src/version.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const HOME = "/Users/alice";
const j = (...parts: string[]) => parts.join("");
const FAKE = {
	tailscale: ["tskey", "auth", j("kXXXX", "CNTRL"), "0".repeat(16)].join("-"),
	github: j("gh", "p_", "0123456789abcdef", "ABCDEF0123456789abcd"),
	githubPat: j(
		"github",
		"_pat_",
		"11XXXXXXX0123456789_",
		"abcdefghijklmnopqrstuv",
	),
	anthropic: j("sk", "-ant-api03-", "X".repeat(24)),
	hex: j("0123456789abcdef".repeat(2), "01234567"),
	jwt: [
		j("ey", "J", "hbGciOiJub25lIn0"),
		j("ey", "J", "zdWIiOiJ0ZXN0In0"),
		"c2lnbmF0dXJlLXZhbHVl",
	].join("."),
	aws: j("AK", "IA", "XXXXXXXXXXXXXXXX"),
	npm: j("np", "m_", "abcdefghijklmnopqrstuvwxyz0123"),
	slack: j("xo", "xb-", "1234567890-abcdefghij"),
	base64: j("QWxhZGRpbjpvcGVuIHNlc2FtZQ0K", "9xY2lmZm9yZDEyMzQ1Njc4OTA="),
	basic: j("dXNlcjpw", "YXNzd29yZA"),
};
const OPERATOR = { kind: "human", login: "me@example.com" } as Principal;
const report = (o: Partial<LocalDiagnostics> = {}): LocalDiagnostics => ({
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
		const printed: string[] = [];
		const c = new Checks((x) => printed.push(checkLine(x)));
		c.ok("daemon 2.0.0 running");
		c.group = "mesh";
		c.bad("no node certificate yet", "run `pulsar mesh on`");
		c.note("no other devices signed in as you");
		expect(c.list).toEqual([
			{ group: "daemon", level: "ok", text: "daemon 2.0.0 running", fix: null },
			{
				group: "mesh",
				level: "bad",
				text: "no node certificate yet",
				fix: "run `pulsar mesh on`",
			},
			{
				group: "mesh",
				level: "note",
				text: "no other devices signed in as you",
				fix: null,
			},
		]);
		expect(printed).toEqual([
			"✓ daemon 2.0.0 running",
			"✗ no node certificate yet: run `pulsar mesh on`",
			"· no other devices signed in as you",
		]);
		expect(c.problems).toBe(1);

		for (const [raw, want] of [
			["2.1.328 (Claude Code)\n", "2.1.328"],
			["codex-cli 0.169.0", "0.169.0"],
			["omp v19.1.0-beta.2", "19.1.0-beta.2"],
			["dev build\nmore", "dev build"],
			["", null],
		] as const)
			expect(parseVersion(raw)).toBe(want);

		const parsed = parseBinLines(
			"\x1b]7;file://h\x07welcome\nPULSAR_BIN:claude:/Users/a/.local/bin/claude\nPULSAR_BIN:pi:relative\nPULSAR_PATH:/Users/a/bin:/usr/bin\n",
		);
		expect([
			[...parsed.bins],
			parsed.path,
			parseBinLines("nothing").path,
		]).toEqual([
			[["claude", "/Users/a/.local/bin/claude"]],
			"/Users/a/bin:/usr/bin",
			null,
		]);
		expect(
			parseDoctorOutput(
				'starting the daemon...\n{"version":"2.0.0","checks":[]}\n',
			),
		).toEqual({
			version: "2.0.0",
			checks: [],
		});
		expect(parseDoctorOutput("no json\n{broken")).toBeNull();

		withTempDir("pulsar-diag-", (dir) => {
			const [node, cli] = [join(dir, "node"), join(dir, "cli.js")];
			writeFileSync(node, "");
			writeFileSync(cli, "");
			writeShim(node, cli, dir);
			const bin = join(dir, ".local", "bin");
			const svcPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(
				delimiter,
			);
			const shPath = [bin, "/opt/homebrew/bin", "/usr/bin", "/bin"].join(
				delimiter,
			);
			expect(shimStatus(dir, svcPath)).toMatchObject({
				ok: false,
				message: expect.stringContaining("is not on PATH here"),
			});
			expect(commandPath(true, shPath, svcPath)).toBe(shPath);
			expect(shimStatus(dir, shPath)).toEqual({
				ok: true,
				message: `\`pulsar\` command: ${join("~", ".local", "bin", process.platform === "win32" ? "pulsar.cmd" : "pulsar")}`,
			});
			expect([
				commandPath(false, null, svcPath),
				commandPath(true, null, svcPath),
			]).toEqual([svcPath, null]);

			mkdirSync(bin, { recursive: true });
			writeFileSync(join(bin, "fakeharness"), "#!/bin/sh\n", { mode: 0o755 });
			withEnv({ PATH: ["/usr/bin", "/bin"].join(delimiter) }, () => {
				const clients = [
					{
						id: "fakeharness",
						detect: (p?: string) => !!which("fakeharness", p),
					},
				];
				expect(detectHarnesses(clients, false, null).detected).toEqual([]);
				expect(
					detectHarnesses(
						clients,
						true,
						[bin, "/usr/bin", "/bin"].join(delimiter),
					),
				).toEqual({ detected: clients, partial: false });
				expect(detectHarnesses(clients, true, null)).toEqual({
					detected: [],
					partial: true,
				});
			});
		});
	});
});

describe("redaction", () => {
	test("redacts home paths, all credential shapes & full reports idempotently", () => {
		for (const [raw, want] of [
			[
				"background service file /Users/alice/Library/LaunchAgents/x.plist is missing",
				"background service file ~/Library/LaunchAgents/x.plist is missing",
			],
			[
				"the hook runs /home/bob/.local/bin/node",
				"the hook runs ~/.local/bin/node",
			],
			[
				"certificate key /Users/alice/.local/x.key is readable",
				"certificate key ~/.local/x.key is readable",
			],
		] as const)
			expect(redact(raw, HOME)).toBe(want);

		const planted = [
			`daemon: auth failed with ${FAKE.tailscale}`,
			"fetch https://user:pa55phrase@example.com/x failed",
			"Authorization: Bearer abc.def.ghi rejected",
			"token=s3cr3tvalue&next=1",
			'"password": "pa55word"',
			`gh said ${FAKE.github}`,
			`key ${FAKE.anthropic}`,
			`secret ${FAKE.hex}`,
		];
		const out = planted.map((s) => redact(s, HOME)).join("\n");
		for (const secret of [
			FAKE.tailscale.slice(11),
			"pa55phrase",
			"abc.def.ghi",
			"s3cr3tvalue",
			"pa55word",
			FAKE.github.slice(0, 8),
			FAKE.anthropic.slice(0, 12),
			FAKE.hex.slice(0, 32),
		])
			expect(out).not.toContain(secret);
		expect(out).toContain("[redacted]");
		expect(planted.map((x) => redact(redact(x, HOME), HOME)).join("\n")).toBe(
			out,
		);
		for (const p of [
			"service runs /usr/local/lib/node_modules/pulsar/dist/cli.js, not the current install",
			"the hook runs /opt/pulsar/versions/2.0.0-abcdefabcdef/lib/node_modules_cache_dir_x/cli.js",
			"node certificate valid for 89 days",
		])
			expect(redact(p, HOME)).toBe(p);

		for (const [text, secret] of [
			[`session ${FAKE.jwt} rejected`, FAKE.jwt.slice(0, 20)],
			[`aws said ${FAKE.aws} is invalid`, FAKE.aws],
			[`npm ${FAKE.npm} expired`, FAKE.npm.slice(0, 10)],
			[`slack ${FAKE.slack} refused`, FAKE.slack.slice(0, 12)],
			[`key material ${FAKE.base64} leaked`, FAKE.base64.slice(0, 16)],
			[`Authorization: Basic ${FAKE.basic} sent`, FAKE.basic],
			[`gh ${FAKE.githubPat} failed`, FAKE.githubPat.slice(0, 18)],
		] as const) {
			const r = redact(text, HOME);
			expect(r).not.toContain(secret);
			expect(r).toContain("[redacted]");
		}

		expect(
			redactReport(
				report({
					checks: [
						{
							group: "daemon",
							level: "bad",
							text: "daemon: /Users/alice/x failed token=abc123",
							fix: "chmod 600 /Users/alice/.ssh/id",
						},
					],
				}),
				HOME,
			).checks[0],
		).toEqual({
			group: "daemon",
			level: "bad",
			text: "daemon: ~/x failed token=[redacted]",
			fix: "chmod 600 ~/.ssh/id",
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
		expect(r).toMatchObject({ uptimeS: 0, agents: 3 });
		expect(r!.checks.map((c) => [c.group, c.level, c.text.length])).toEqual([
			["mesh", "bad", 2],
			["other", "ok", 500],
		]);
		expect(r!.facts).toEqual({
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
		});
		expect([
			cleanLocalDiagnostics({ checks: [] }),
			cleanLocalDiagnostics("nope"),
		]).toEqual([null, null]);

		const skew = versionSkew([
			{ name: "studio", version: "2.1.0" },
			{ name: "mbp", version: "2.0.3" },
			{ name: "box", version: null },
			{ name: "pi", version: "2.1.0-rc.1" },
		]);
		expect(skew.newest).toBe("2.1.0");
		expect([...skew.upgrade]).toEqual([
			["mbp", "upgrade pulsar on mbp (2.0.3; newest is 2.1.0)"],
			["pi", "upgrade pulsar on pi (2.1.0-rc.1; newest is 2.1.0)"],
		]);
		expect(versionSkew([{ name: "a", version: "1.0.0" }]).upgrade.size).toBe(0);
	});

	test("runner deduplicates, caches, throttles failures & rejects bad stdout", async () => {
		const doctorOut = (checks: unknown[]) =>
			JSON.stringify({
				version: "9.9.9",
				checks,
				facts: { tailscale: null, certDays: 30, harnesses: [] },
			});
		let runs = 0;
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let now = 1_000_000;
		const r1 = new LocalDiagnosticsRunner({
			doctor: async () => {
				runs++;
				await gate;
				return {
					stdout: doctorOut([
						{
							group: "daemon",
							level: "bad",
							text: `node binary ${HOME}/n is missing`,
							fix: "re-run `pulsar setup`",
						},
					]),
					error: "exit 1",
				};
			},
			daemon: () => ({ agents: 4, eventLoop: { p99: 3, max: 9, stalls: 0 } }),
			home: HOME,
			now: () => now,
			uptimeS: () => 61.4,
		});
		const a = r1.read();
		const b = r1.read(true);
		release();
		const [ra, rb] = await Promise.all([a, b]);
		expect([runs, ra === rb]).toEqual([1, true]);
		expect(ra).toMatchObject({
			version: VERSION,
			uptimeS: 61,
			agents: 4,
			eventLoop: { p99: 3, max: 9, stalls: 0 },
			facts: { certDays: 30 },
			checkedAt: now,
		});
		expect(ra.checks[0]!.text).toBe("node binary ~/n is missing");
		now += 5000;
		await r1.read();
		expect(runs).toBe(1);
		await r1.read(true);
		expect(runs).toBe(2);
		now += 60_000;
		await r1.read();
		expect(runs).toBe(3);

		runs = 0;
		now = 1_000_000;
		const r2 = new LocalDiagnosticsRunner({
			doctor: async () => ({
				runs: runs++,
				stdout: doctorOut([]),
				error: null,
			}),
			daemon: () => ({ agents: 0, eventLoop: null }),
			now: () => now,
		});
		const first = await r2.read(true);
		now += MIN_FRESH_MS - 1;
		expect(await r2.read(true)).toBe(first);
		expect(runs).toBe(1);
		now += 2;
		await r2.read(true);
		expect(runs).toBe(2);

		runs = 0;
		now = 1_000_000;
		const rFail = new LocalDiagnosticsRunner({
			doctor: async () => {
				runs++;
				return { stdout: "", error: "boom" };
			},
			daemon: () => ({ agents: 0, eventLoop: null }),
			now: () => now,
		});
		await expect(rFail.read()).rejects.toThrow("doctor did not answer: boom");
		now += 1000;
		await expect(rFail.read()).rejects.toThrow("boom");
		await expect(rFail.read(true)).rejects.toThrow("boom");
		expect(runs).toBe(1);
		now += MIN_FRESH_MS;
		await expect(rFail.read(true)).rejects.toThrow("boom");
		now += FRESH_MS - 1;
		await expect(rFail.read()).rejects.toThrow("boom");
		expect(runs).toBe(2);
		now += 2;
		await expect(rFail.read()).rejects.toThrow("boom");
		expect(runs).toBe(3);

		const bad = new LocalDiagnosticsRunner({
			doctor: async () => ({ stdout: "Segmentation fault", error: "killed" }),
			daemon: () => ({ agents: 0, eventLoop: null }),
		});
		await expect(bad.read()).rejects.toThrow("doctor did not answer: killed");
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
		];
		const hello: Record<string, string> = {
			"m-new": VERSION,
			"m-old": "1.9.0",
			"m-off": "2.0.0",
		};
		const asked: unknown[] = [];
		const fed = {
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
		};
		return { fed: fed as unknown as Federation, asked };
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
		});
		const self = { id: "m-self", name: "laptop" };
		const pool = new RemoteDiagnostics(fed);
		const list = diagnosticsList(self, pool);
		expect(asked).toEqual([]);
		expect(
			list.machines.map((m) => [m.name, m.pending, m.error, m.upgrade]),
		).toEqual([
			["laptop", true, null, null],
			["studio", true, null, null],
			[
				"mbp",
				true,
				null,
				`upgrade pulsar on mbp (1.9.0; newest is ${VERSION})`,
			],
			[
				"box",
				false,
				"asleep 14m",
				`upgrade pulsar on box (2.0.0; newest is ${VERSION})`,
			],
		]);
		expect(list.newest).toBe(VERSION);

		const one = (id: string) =>
			machineDiagnostics(self, local, pool, id, OPERATOR, true);
		const [mine, studio, mbp, box] = await Promise.all(
			["m-self", "m-new", "m-old", "m-off"].map(one),
		);
		expect(asked).toEqual([
			["m-new/", { op: "diag.read", fresh: true }],
			["m-old/", { op: "diag.read", fresh: true }],
		]);
		expect(mine).toMatchObject({
			self: true,
			version: VERSION,
			error: null,
			pending: false,
		});
		expect(mine!.report).not.toBeNull();
		expect(studio).toMatchObject({
			version: VERSION,
			error: null,
			upgrade: null,
			pending: false,
		});
		expect(mbp).toMatchObject({
			report: null,
			version: "1.9.0",
			error: "upgrade pulsar on mbp to see its checks",
		});
		expect(box).toMatchObject({
			report: null,
			error: "asleep 14m",
			pending: false,
		});
		await expect(one("m-nope")).rejects.toThrow("no such machine");
		expect(await one("laptop")).toMatchObject({
			self: true,
			machineId: "m-self",
		});
		asked.length = 0;
		expect(await one("studio")).toMatchObject({
			machineId: "m-new",
			name: "studio",
		});
		expect(asked).toEqual([["m-new/", { op: "diag.read", fresh: true }]]);

		const tFed = fakeFed(async () => {
			throw new RpcError(
				"unreachable",
				"The operation was aborted due to timeout",
			);
		}).fed;
		expect(
			(await new RemoteDiagnostics(tFed).one("m-new", false, OPERATOR))?.error,
		).toBe("studio did not answer within 35 s");
		const badFed = fakeFed(async () => ({
			ok: true,
			report: { checks: "x" },
		})).fed;
		expect(
			(await new RemoteDiagnostics(badFed).one("m-new", false, OPERATOR))
				?.error,
		).toBe("sent no report");
	});
});
