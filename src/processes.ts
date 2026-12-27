import { exec, type Lane } from "./exec.ts";

export interface ProcessInfo {
	pid: number;
	ppid: number;
	args: string;
}

const WINDOWS = process.platform === "win32";

const psCommand = () => process.env.PULSAR_PS || "ps";

function powershell(script: string, lane: Lane, timeoutMs = 10_000) {
	return exec(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-InputFormat",
			"None",
			"-Command",
			`[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`,
		],
		{ maxBuffer: 32 * 1024 * 1024, timeoutMs, lane },
	);
}

async function windowsTable(
	lane: Lane,
): Promise<Map<number, ProcessInfo> | null> {
	const r = await powershell(
		'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)" }',
		lane,
	);
	if (!r.ok) return null;
	const table = new Map<number, ProcessInfo>();
	for (const line of r.stdout.split(/\r?\n/)) {
		const [pid, ppid, ...args] = line.split("\t");
		if (!pid || !/^\d+$/.test(pid)) continue;
		table.set(Number(pid), {
			pid: Number(pid),
			ppid: Number(ppid),
			args: args.join("\t"),
		});
	}
	return table.size ? table : null;
}

function parsePs(out: string): Map<number, ProcessInfo> {
	const table = new Map<number, ProcessInfo>();
	for (const line of out.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (m)
			table.set(Number(m[1]), {
				pid: Number(m[1]),
				ppid: Number(m[2]),
				args: m[3]!,
			});
	}
	return table;
}

let snapshot: { at: number; table: Map<number, ProcessInfo> } | null = null;
let lastGood: Map<number, ProcessInfo> | null = null;
let pending: Promise<Map<number, ProcessInfo> | null> | null = null;

export async function processSnapshot(
	maxAgeMs = 2000,
	lane: Lane = "background",
): Promise<Map<number, ProcessInfo>> {
	return (
		(await freshProcessSnapshot(maxAgeMs, lane)) ??
		lastGood ??
		new Map<number, ProcessInfo>()
	);
}

async function fetchProcessTable(
	lane: Lane,
): Promise<Map<number, ProcessInfo> | null> {
	if (WINDOWS && !process.env.PULSAR_PS) return windowsTable(lane);
	const r = await exec(psCommand(), ["-axo", "pid=,ppid=,args="], {
		maxBuffer: 32 * 1024 * 1024,
		timeoutMs: 5000,
		lane,
	});
	return r.ok ? parsePs(r.stdout) : null;
}

/** On Windows, each `processRow` costs a PowerShell start and a full table. */
export const ROW_READS_TABLE = WINDOWS;

/**
 * Reads one process. Give `ps` one ID at a time: on macOS a list of two costs
 * more than a list of every process.
 */
export async function processRow(pid: number): Promise<ProcessInfo | null> {
	if (WINDOWS) return (await fetchProcessTable("user"))?.get(pid) ?? null;
	const r = await exec(
		psCommand(),
		["-ww", "-o", "pid=,ppid=,args=", "-p", String(pid)],
		{ maxBuffer: 4 * 1024 * 1024, timeoutMs: 5000, lane: "user" },
	);
	return parsePs(r.stdout).get(pid) ?? null;
}

/** Reads every process, for a system where `processRow` finds nothing. */
export async function processTable(): Promise<Map<number, ProcessInfo>> {
	return (await fetchProcessTable("user")) ?? new Map();
}

export function freshProcessSnapshot(
	maxAgeMs = 2000,
	lane: Lane = "background",
): Promise<Map<number, ProcessInfo> | null> {
	const age = snapshot ? Date.now() - snapshot.at : -1;
	if (snapshot && age >= 0 && age < maxAgeMs)
		return Promise.resolve(snapshot.table);
	pending ??= fetchProcessTable(lane)
		.then((table) => {
			if (!table?.size) {
				snapshot = null;
				return null;
			}
			snapshot = { at: Date.now(), table };
			lastGood = table;
			return table;
		})
		.finally(() => {
			pending = null;
		});
	return pending;
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

let selfStart: string | null = null;

export async function processStart(
	pid: number,
	lane: Lane = "user",
): Promise<string | null> {
	if (pid === process.pid && selfStart !== null) return selfStart;
	let out: string | null;
	if (WINDOWS) {
		const w = await powershell(
			`(Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
			lane,
		);
		out = (w.ok && w.stdout.trim()) || null;
	} else {
		const r = await exec("ps", ["-o", "lstart=", "-p", String(pid)], {
			timeoutMs: 5000,
			lane,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				TZ: "UTC",
				LC_ALL: "C",
			},
		});
		out = r.ok ? r.stdout.trim().replace(/\s+/g, " ") || null : null;
	}
	if (out && pid === process.pid) selfStart = out;
	return out;
}

export async function execLsof(
	args: string[],
	opts?: Parameters<typeof exec>[2],
) {
	const r = await exec("lsof", args, opts);
	if (
		process.platform === "darwin" &&
		r.code === null &&
		!r.timedOut &&
		!r.overflow
	) {
		return exec("/usr/sbin/lsof", args, opts);
	}
	return r;
}
