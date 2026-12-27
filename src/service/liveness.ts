import { exec } from "../exec.ts";
import type { LivenessSupport } from "../harnesses/types.ts";
import { pidAlive, processStart } from "../processes.ts";
import type { Agent } from "../types.ts";

export type Evidence = "alive" | "dead" | "unknown";
interface LivenessDeps {
	support(agent: Agent): LivenessSupport | null;
	connected(agent: Agent): boolean;
	scanned(agent: Agent): boolean;
	hostMatches(agent: Agent, args: string): boolean;
}

type Host = { start: string; args: string };
type HostReader = (pids: number[]) => Promise<Map<number, Host> | null>;

// Keep disconnects and periodic checks on the same decision path.
export class Liveness {
	private readonly births = new Map<string, { pid: number; start: string }>();
	private readonly deps: LivenessDeps;
	private readonly hosts: HostReader;
	constructor(deps: LivenessDeps, hosts: HostReader = readHosts) {
		this.deps = deps;
		this.hosts = hosts;
	}
	forget(id: string) {
		this.births.delete(id);
	}
	async judge(agents: readonly Agent[]): Promise<Map<string, Evidence>> {
		const groups = new Map<LivenessSupport, Agent[]>();
		const pids = new Set<number>();
		for (const a of agents) {
			const support = this.deps.support(a);
			if (support?.probe) {
				const group = groups.get(support) ?? [];
				group.push(a);
				groups.set(support, group);
			}
			if (a.pid && !support?.sharedHost?.(a)) pids.add(a.pid);
		}
		const out = new Map<string, Evidence>();
		const hosts = await this.hosts([...pids]).catch(() => null);
		await Promise.all(
			[...groups].map(async ([support, list]) => {
				const evidence = await support.probe!(list).catch(() => null);
				for (const a of list) {
					const e = evidence?.get(a.id);
					if (e) out.set(a.id, e);
				}
			}),
		);
		for (const a of agents) {
			if (out.has(a.id)) continue;
			const connected = this.deps.connected(a);
			const seen = this.deps.scanned(a);
			const pid = a.pid;
			if (pid && !this.deps.support(a)?.sharedHost?.(a)) {
				const host = hosts?.get(pid);
				const known = this.births.get(a.id);
				const expected =
					a.meta.processStart || (known?.pid === pid ? known.start : undefined);
				if (host && expected && expected !== host.start) {
					out.set(a.id, "dead");
					continue;
				}
				if (
					host &&
					(a.meta.acp === "1" || this.deps.hostMatches(a, host.args))
				) {
					this.births.set(a.id, { pid, start: host.start });
					out.set(a.id, "alive");
					continue;
				}
				if (!pidAlive(pid) && (!connected || expected)) {
					out.set(a.id, "dead");
					continue;
				}
				if (!host && pidAlive(pid) && !connected && !seen) {
					out.set(a.id, "unknown");
					continue;
				}
			}
			out.set(a.id, connected || seen ? "alive" : "dead");
		}
		return out;
	}
}

// Read only tracked processes. A failed query supplies no negative evidence.
export async function readHosts(
	pids: number[],
): Promise<Map<number, Host> | null> {
	const out = new Map<number, Host>();
	if (!pids.length) return out;
	if (process.platform === "win32") {
		for (const pid of pids) {
			const start = await processStart(pid, "background");
			if (start) out.set(pid, { start, args: "" });
		}
		return out;
	}
	// On macOS, `ps -p` with two or more IDs costs about 18 times as much CPU as
	// a list of every process.
	if (process.platform === "darwin" && pids.length > 1)
		return readHostsFromList(pids);
	const r = await ps(["-ww", "-o", "pid=,lstart=,args=", "-p", pids.join(",")]);
	if (!r.ok && !r.stdout.trim()) return null;
	for (const { pid, start, rest } of hostRows(r.stdout))
		out.set(pid, { start, args: rest });
	return out;
}

const ps = (args: string[]) =>
	exec("ps", args, {
		timeoutMs: 5000,
		maxBuffer: 32 * 1024 * 1024,
		lane: "background",
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			TZ: "UTC",
			LC_ALL: "C",
		},
	});

function* hostRows(text: string) {
	for (const line of text.split("\n")) {
		const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
		if (m)
			yield {
				pid: Number(m[1]),
				start: m[2]!.replace(/\s+/g, " "),
				rest: m[3]!,
			};
	}
}

const hostCache = new Map<number, Host & { name: string }>();

/**
 * Arguments are the slow part of a process list. A process gets new ones only
 * with `exec`, which also changes its kernel name, so read them again only when
 * the start time or that name differs.
 */
async function readHostsFromList(
	pids: number[],
): Promise<Map<number, Host> | null> {
	const names = await ps(["-axo", "pid=,lstart=,ucomm="]);
	if (!names.ok) return null;
	const wanted = new Set(pids);
	const now = new Map<number, { start: string; name: string }>();
	for (const { pid, start, rest } of hostRows(names.stdout))
		if (wanted.has(pid)) now.set(pid, { start, name: rest });
	const changed = [...now].some(([pid, n]) => {
		const old = hostCache.get(pid);
		return old?.start !== n.start || old.name !== n.name;
	});
	if (changed) {
		const full = await ps(["-axww", "-o", "pid=,lstart=,args="]);
		if (!full.ok) return null;
		for (const { pid, start, rest } of hostRows(full.stdout)) {
			const n = now.get(pid);
			if (n) hostCache.set(pid, { start, args: rest, name: n.name });
		}
	}
	const out = new Map<number, Host>();
	for (const pid of now.keys()) {
		const host = hostCache.get(pid);
		if (host) out.set(pid, { start: host.start, args: host.args });
	}
	for (const pid of hostCache.keys()) if (!now.has(pid)) hostCache.delete(pid);
	return out;
}
