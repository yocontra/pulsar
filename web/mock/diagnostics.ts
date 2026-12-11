import type * as W from "../../src/http/wire.ts";

const chk = (
	level: W.DiagCheck["level"],
	group: string,
	text: string,
	fix: string | null = null,
): W.DiagCheck => ({ group, level, text, fix });

type RawReport = {
	uptime: number;
	agents: number;
	loop: W.LocalDiagnostics["eventLoop"];
	ts: W.LocalDiagnostics["facts"]["tailscale"];
	cert: number;
	harnesses: W.LocalDiagnostics["facts"]["harnesses"];
	checks: [W.DiagCheck["level"], string, string, string?][];
};

const DATA = JSON.parse(
	`{"studio":{"uptime":302400,"agents":6,"loop":{"p99":12,"max":48,"stalls":0},"ts":{"state":"running","version":"1.104.7","dnsName":"studio.tail1234.ts.net","magicDns":true},"cert":71,"harnesses":[{"id":"claude","label":"Claude Code","version":"2.1.328","configured":true},{"id":"codex","label":"Codex","version":"0.169.0","configured":true}],"checks":[["ok","daemon","daemon 2.1.0 running (pid 4211), 6 live agent(s)"],["ok","daemon","event loop: p99 12 ms, max 48 ms"],["ok","harnesses","Claude Code: configured"],["ok","harnesses","Codex: configured"],["ok","approvals","Claude Code approvals: permission prompts relay to the app"],["ok","remote access","remote access: https://studio.tail1234.ts.net:7337/ for me@example.com"],["ok","mesh","MagicDNS on"],["ok","mesh","node certificate valid for 71 days"],["ok","mesh","background service running (pid 4211)"],["ok","mesh","mbp-a (macOS): Pulsar 2.0.3"],["note","mesh","mbp-b (macOS): asleep 14m"]]},"mbp-a":{"uptime":7500,"agents":2,"loop":{"p99":240,"max":1900,"stalls":3},"ts":{"state":"running","version":"1.102.0","dnsName":"mbp-a.tail1234.ts.net","magicDns":true},"cert":6,"harnesses":[{"id":"claude","label":"Claude Code","version":"2.1.300","configured":true},{"id":"pi","label":"pi","version":null,"configured":false}],"checks":[["ok","daemon","daemon 2.0.3 running (pid 912), 2 live agent(s)"],["note","daemon","event loop: p99 240 ms, max 1900 ms; 3 stall(s) over 200 ms"],["note","harnesses","pi: found, not configured","run \`pulsar setup --client pi\`"],["bad","mesh","background service not loaded (~/Library/LaunchAgents/dev.pulsar.daemon.plist)","run \`pulsar mesh on\`"],["note","mesh","node certificate expires in 6 day(s); the daemon renews it daily"]]}}`,
) as Record<"studio" | "mbp-a", RawReport>;

const SPECS: [
	"studio" | "mbp-a" | "mbp-b" | "desk",
	string,
	string | null,
	string | null,
	boolean,
][] = [
	["studio", "2.1.0", null, null, true],
	[
		"mbp-a",
		"2.0.3",
		null,
		"upgrade pulsar on mbp-a (2.0.3; newest is 2.1.0)",
		false,
	],
	["mbp-b", "2.1.0", "asleep 14m", null, false],
	[
		"desk",
		"1.9.2",
		"upgrade pulsar on desk to see its checks",
		"upgrade pulsar on desk (1.9.2; newest is 2.1.0)",
		false,
	],
];

const mkReport = (version: string, d: RawReport): W.LocalDiagnostics => ({
	version,
	platform: "darwin",
	uptimeS: d.uptime,
	agents: d.agents,
	eventLoop: d.loop,
	checks: d.checks.map(([l, g, t, f]) => chk(l, g, t, f ?? null)),
	facts: { tailscale: d.ts, certDays: d.cert, harnesses: d.harnesses },
	checkedAt: Date.now() - 20_000,
});

const machines = (): W.MachineDiagnostics[] =>
	SPECS.map(([id, version, error, upgrade, self]) => ({
		machineId: id,
		name: id,
		self,
		version,
		error,
		upgrade,
		pending: false,
		report:
			id in DATA ? mkReport(version, DATA[id as keyof typeof DATA]) : null,
	}));

const knobs = {
	hold: {} as Record<string, number>,
	timeout: [] as string[],
	problem: null as string | null,
};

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

export const diagnosticsList = (): W.DiagnosticsReport => ({
	newest: "2.1.0",
	machines: machines().map((m) => ({
		...m,
		report: null,
		error: m.machineId === "mbp-b" ? m.error : null,
		pending: m.machineId !== "mbp-b",
	})),
});

export async function machineDiagnostics(
	id: string,
	extra: W.DiagCheck[] = [],
): Promise<W.MachineDiagnostics | null> {
	let m = machines().find((x) => x.machineId === id);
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
