import { checkSentence, fixSentence } from "../../src/diagnostics/checks.ts";
import type * as W from "../../src/http/wire.ts";

const chk = (
	level: W.DiagCheck["level"],
	group: string,
	text: string,
	fix: string | null = null,
): W.DiagCheck => ({
	group,
	level,
	text: checkSentence(text),
	fix: fix === null ? null : fixSentence(fix),
});
const ok = (group: string, text: string) => chk("ok", group, text);

function report(
	version: string,
	checks: W.DiagCheck[],
	o: Partial<W.LocalDiagnostics> = {},
): W.LocalDiagnostics {
	return {
		version,
		platform: "darwin",
		uptimeS: 3 * 86_400 + 4 * 3600,
		agents: 6,
		eventLoop: { p99: 12, max: 48, stalls: 0 },
		checks,
		facts: {
			tailscale: {
				state: "running",
				version: "1.104.7",
				dnsName: "studio.tail1234.ts.net",
				magicDns: true,
			},
			certDays: 71,
			harnesses: [
				{
					id: "claude",
					label: "Claude Code",
					version: "2.1.328",
					configured: true,
				},
				{ id: "codex", label: "Codex", version: "0.169.0", configured: true },
			],
		},
		checkedAt: Date.now() - 20_000,
		...o,
	};
}

function full(): W.DiagnosticsReport {
	return {
		newest: "2.1.0",
		machines: [
			{
				machineId: "studio",
				name: "studio",
				self: true,
				version: "2.1.0",
				error: null,
				upgrade: null,
				pending: false,
				report: report("2.1.0", [
					ok("daemon", "daemon 2.1.0 running (pid 4211), 6 live agent(s)"),
					ok("daemon", "event loop: p99 12 ms, max 48 ms"),
					ok("harnesses", "Claude Code: configured"),
					ok("harnesses", "Codex: configured"),
					ok(
						"approvals",
						"Claude Code approvals: permission prompts relay to the app",
					),
					ok(
						"remote access",
						"remote access: https://studio.tail1234.ts.net:7337/ for me@example.com",
					),
					ok("mesh", "MagicDNS on"),
					ok("mesh", "node certificate valid for 71 days"),
					ok("mesh", "background service running (pid 4211)"),
					ok("mesh", "mbp-a (macOS): Pulsar 2.0.3"),
					chk("note", "mesh", "mbp-b (macOS): asleep 14m"),
				]),
			},
			{
				machineId: "mbp-a",
				name: "mbp-a",
				self: false,
				version: "2.0.3",
				error: null,
				upgrade: "upgrade pulsar on mbp-a (2.0.3; newest is 2.1.0)",
				pending: false,
				report: report(
					"2.0.3",
					[
						ok("daemon", "daemon 2.0.3 running (pid 912), 2 live agent(s)"),
						chk(
							"note",
							"daemon",
							"event loop: p99 240 ms, max 1900 ms; 3 stall(s) over 200 ms",
						),
						chk(
							"note",
							"harnesses",
							"pi: found, not configured",
							"run `pulsar setup --client pi`",
						),
						chk(
							"bad",
							"mesh",
							"background service not loaded (~/Library/LaunchAgents/dev.pulsar.daemon.plist)",
							"run `pulsar mesh on`",
						),
						chk(
							"note",
							"mesh",
							"node certificate expires in 6 day(s); the daemon renews it daily",
						),
					],
					{
						uptimeS: 2 * 3600 + 5 * 60,
						agents: 2,
						eventLoop: { p99: 240, max: 1900, stalls: 3 },
						facts: {
							tailscale: {
								state: "running",
								version: "1.102.0",
								dnsName: "mbp-a.tail1234.ts.net",
								magicDns: true,
							},
							certDays: 6,
							harnesses: [
								{
									id: "claude",
									label: "Claude Code",
									version: "2.1.300",
									configured: true,
								},
								{ id: "pi", label: "pi", version: null, configured: false },
							],
						},
					},
				),
			},
			{
				machineId: "mbp-b",
				name: "mbp-b",
				self: false,
				version: "2.1.0",
				error: "asleep 14m",
				upgrade: null,
				pending: false,
				report: null,
			},
			{
				machineId: "desk",
				name: "desk",
				self: false,
				version: "1.9.2",
				error: "upgrade pulsar on desk to see its checks",
				upgrade: "upgrade pulsar on desk (1.9.2; newest is 2.1.0)",
				pending: false,
				report: null,
			},
		],
	};
}

const knobs: {
	hold: Record<string, number>;
	timeout: string[];
	problem: string | null;
} = { hold: {}, timeout: [], problem: null };
export function mockDiagnostics(b: {
	hold?: Record<string, number>;
	timeout?: string[];
	problem?: string | null;
	reset?: boolean;
}) {
	if (b.reset) Object.assign(knobs, { hold: {}, timeout: [], problem: null });
	if (b.problem !== undefined) knobs.problem = b.problem;
	if (b.hold) knobs.hold = b.hold;
	if (b.timeout) knobs.timeout = b.timeout;
	return { ok: true };
}

export function diagnosticsList(): W.DiagnosticsReport {
	const r = full();
	return {
		newest: r.newest,
		machines: r.machines.map((m) => ({
			...m,
			report: null,
			error: m.machineId === "mbp-b" ? m.error : null,
			pending: m.machineId !== "mbp-b",
		})),
	};
}

export async function machineDiagnostics(
	id: string,
	extra: W.DiagCheck[] = [],
): Promise<W.MachineDiagnostics | null> {
	let m = full().machines.find((x) => x.machineId === id);
	if (!m) return null;
	if (m.self && m.report && extra.length)
		m = {
			...m,
			report: { ...m.report, checks: [...m.report.checks, ...extra] },
		};
	if (knobs.hold[id]) await new Promise((r) => setTimeout(r, knobs.hold[id]));
	if (knobs.timeout.includes(id))
		return {
			...m,
			report: null,
			error: `${m.name} did not answer within 35 s`,
		};
	if (m.self && knobs.problem && m.report)
		return {
			...m,
			report: {
				...m.report,
				checkedAt: Date.now(),
				checks: [...m.report.checks, chk("bad", "daemon", knobs.problem)],
			},
		};
	return m;
}
