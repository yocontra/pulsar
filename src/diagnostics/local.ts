import { homedir } from "node:os";
import { exec } from "../exec.ts";
import type { LocalDiagnostics } from "../http/wire.ts";
import { fail } from "../rpc.ts";
import { VERSION } from "../version.ts";
import { cleanChecks, cleanFacts, redact, redactReport } from "./checks.ts";

const DOCTOR_TIMEOUT_MS = 30_000;
export const FRESH_MS = 15_000;
export const MIN_FRESH_MS = 3000;

export interface LocalDiagnosticsDeps {
	doctor?: () => Promise<{ stdout: string; error: string | null }>;
	daemon: () => {
		agents: number;
		eventLoop: { p99: number; max: number; stalls: number } | null;
	};
	home?: string;
	now?: () => number;
	uptimeS?: () => number;
}

async function runOwnDoctor() {
	const cli = process.argv[1];
	if (!cli) return { stdout: "", error: "the daemon's CLI is unknown" };
	const r = await exec(process.execPath, [cli, "doctor", "--json"], {
		lane: "user",
		timeoutMs: DOCTOR_TIMEOUT_MS,
		maxBuffer: 2 * 1024 * 1024,
	});
	return {
		stdout: r.stdout,
		error: r.timedOut ? "doctor took too long" : r.error,
	};
}

export function parseDoctorOutput(stdout: string): unknown {
	const lines = stdout.split("\n").reverse();
	for (const line of lines) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		try {
			return JSON.parse(t);
		} catch {}
	}
	return null;
}

export class LocalDiagnosticsRunner {
	private readonly deps: LocalDiagnosticsDeps;
	private last:
		| { at: number; report: LocalDiagnostics }
		| { at: number; error: Error }
		| null = null;
	private running: Promise<LocalDiagnostics> | null = null;

	constructor(deps: LocalDiagnosticsDeps) {
		this.deps = deps;
	}

	read(fresh = false): Promise<LocalDiagnostics> {
		if (this.running) return this.running;
		const last = this.last;
		if (last && this.now() - last.at < (fresh ? MIN_FRESH_MS : FRESH_MS))
			return "report" in last
				? Promise.resolve(last.report)
				: Promise.reject(last.error);
		this.running = this.run().then(
			(report) => {
				this.last = { at: this.now(), report };
				this.running = null;
				return report;
			},
			(e: Error) => {
				this.last = { at: this.now(), error: e };
				this.running = null;
				throw e;
			},
		);
		return this.running;
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private async run(): Promise<LocalDiagnostics> {
		const out = await (this.deps.doctor ?? runOwnDoctor)();
		const raw = parseDoctorOutput(out.stdout) as Record<string, unknown> | null;
		const home = this.deps.home ?? homedir();
		if (!raw || !Array.isArray(raw.checks))
			fail(
				"unreachable",
				redact(
					`doctor did not answer${out.error ? `: ${out.error}` : ""}`,
					home,
				),
			);
		const d = this.deps.daemon();
		const report: LocalDiagnostics = {
			version: VERSION,
			platform: process.platform,
			uptimeS: Math.round(this.deps.uptimeS?.() ?? process.uptime()),
			agents: d.agents,
			eventLoop: d.eventLoop,
			checks: cleanChecks(raw.checks),
			facts: cleanFacts(raw.facts),
			checkedAt: this.deps.now?.() ?? Date.now(),
		};
		return redactReport(report, home);
	}
}
