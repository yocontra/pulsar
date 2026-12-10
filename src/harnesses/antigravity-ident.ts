import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { type ExecResult, exec, type Lane } from "../exec.ts";
import { currentCli } from "../paths.ts";
import {
	execLsof,
	freshProcessSnapshot,
	type ProcessInfo,
} from "../processes.ts";
import { tailAsync } from "../util.ts";
import type { HarnessIdent } from "./types.ts";

export const ANTIGRAVITY_SESSION_ID =
	/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function antigravityConversations(home = process.env.HOME || homedir()) {
	return join(home, ".gemini", "antigravity-cli", "conversations");
}

/** lsof can report several open history databases. Only bind an unambiguous one. */
export function antigravityFiles(output: string, directory: string) {
	const norm = (p: string) => p.replaceAll("\\", "/");
	const dir = norm(directory);
	const root = posix.dirname(dir);
	let fd = "";
	let cwd: string | null = null;
	const sessions = new Set<string>();
	const logs = new Set<string>();
	const presence = new Set<string>();
	const stores = new Set<string>();
	const presenceDir = posix.join(root, "presence");
	const logDir = posix.join(root, "log");
	for (const line of output.split("\n")) {
		if (line.startsWith("f")) fd = line.slice(1);
		if (!/^n(?:\/|[A-Za-z]:[\\/])/.test(line)) continue;
		const path = norm(line.slice(1));
		if (fd === "cwd") cwd = path;
		if (!/^\d+$/.test(fd)) continue;
		const folder = posix.dirname(path);
		if (
			folder === logDir &&
			/^cli-\d{8}_\d{6}\.log$/.test(posix.basename(path))
		)
			logs.add(path);
		const store = posix.dirname(folder);
		// A conversation database or presence lock scopes the process to its native store.
		if (
			store.endsWith("/.gemini/antigravity-cli") &&
			((posix.basename(folder) === "presence" &&
				path.endsWith(".lock") &&
				ANTIGRAVITY_SESSION_ID.test(posix.basename(path, ".lock"))) ||
				(posix.basename(folder) === "conversations" &&
					path.endsWith(".db") &&
					ANTIGRAVITY_SESSION_ID.test(posix.basename(path, ".db"))))
		)
			stores.add(store);
		if (posix.dirname(path) === presenceDir && path.endsWith(".lock")) {
			const id = posix.basename(path, ".lock");
			if (ANTIGRAVITY_SESSION_ID.test(id)) presence.add(id);
		}
		if (posix.dirname(path) !== dir) continue;
		const id = posix.basename(path, ".db");
		if (path.endsWith(".db") && ANTIGRAVITY_SESSION_ID.test(id))
			sessions.add(id);
	}
	const latestLog =
		logs.size === 0
			? null
			: logs.size === 1
				? [...logs][0]!
				: [...logs]
						.sort((a, b) => posix.basename(a).localeCompare(posix.basename(b)))
						.at(-1)!;
	return {
		cwd,
		sessions: [...sessions],
		presence: [...presence],
		log: latestLog,
		...(stores.size === 1 && !stores.has(root) && logs.size === 0
			? { foreignStore: true }
			: {}),
	};
}

/** Prioritizes FD 1/2 stdio logs ahead of higher-FD logs opened later. */
export function antigravityLogCandidates(
	output: string,
	directory: string,
): string[] {
	const norm = (p: string) => p.replaceAll("\\", "/");
	const logDir = posix.join(posix.dirname(norm(directory)), "log");
	let fd = "";
	const stdioLogs = new Set<string>();
	const otherLogs = new Set<string>();
	for (const line of output.split("\n")) {
		if (line.startsWith("f")) fd = line.slice(1);
		if (!/^n(?:\/|[A-Za-z]:[\\/])/.test(line)) continue;
		if (!/^\d+$/.test(fd)) continue;
		const path = norm(line.slice(1));
		if (
			posix.dirname(path) === logDir &&
			/^cli-\d{8}_\d{6}\.log$/.test(posix.basename(path))
		) {
			if (fd === "1" || fd === "2") stdioLogs.add(path);
			else otherLogs.add(path);
		}
	}
	const sortNewest = (items: Set<string>) =>
		[...items].sort((a, b) =>
			posix.basename(b).localeCompare(posix.basename(a)),
		);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const path of [...sortNewest(stdioLogs), ...sortNewest(otherLogs)]) {
		if (seen.has(path)) continue;
		seen.add(path);
		out.push(path);
	}
	return out;
}

export async function antigravityProcess(
	pid: number | null,
	requirePresence = false,
	lane: Lane = "background",
) {
	if (!pid || process.platform === "win32")
		return { cwd: null, sessionId: null };
	const result = await execLsof(["-n", "-P", "-w", "-Ffn", "-p", String(pid)], {
		timeoutMs: requirePresence ? 7_500 : 3000,
		maxBuffer: 4 * 1024 * 1024,
		lane,
	});
	if (
		(requirePresence || lane === "user") &&
		(result.timedOut || result.overflow || (!result.ok && result.code !== 1))
	)
		return { cwd: null, sessionId: null };
	// lsof uses canonical paths even when HOME points through a symlink.
	const directory = antigravityConversations();
	const canonical = await realpath(dirname(directory)).catch(() =>
		dirname(directory),
	);
	return antigravitySession(
		result.stdout,
		join(canonical, basename(directory)),
		requirePresence,
	);
}

export async function antigravitySession(
	descriptors: string,
	directory: string,
	requirePresence = false,
) {
	const { cwd, sessions, log, presence, foreignStore } = antigravityFiles(
		descriptors,
		directory,
	);
	if (foreignStore && !sessions.length && !presence.length)
		return { cwd, sessionId: null, foreignStore };
	// The CLI holds the active conversation's lock even when it opens a child's
	// database or subscribes to that child's updates in the same process.
	if (presence.length)
		return { cwd, sessionId: presence.length === 1 ? presence[0]! : null };
	if (requirePresence) return { cwd, sessionId: null };
	const hint =
		log &&
		antigravityActiveConversation(
			await tailAsync(log, 512 * 1024).catch(() => ""),
		);
	if (hint) {
		if (sessions.length) {
			const { antigravityChildOf, antigravityChildParents } = await import(
				"./antigravity-children.ts"
			);
			const parents = sessions.filter(
				(s) =>
					s !== hint &&
					(antigravityChildOf(directory, s, hint) ||
						antigravityChildParents(directory, s).has(hint)),
			);
			if (parents.length === 1) return { cwd, sessionId: parents[0]! };
			if (parents.length > 1) return { cwd, sessionId: null };
			return { cwd, sessionId: sessions.includes(hint) ? hint : null };
		}
		// Idle CLI sessions can close every database but keep their own log open.
		const file = await lstat(join(directory, `${hint}.db`)).catch(() => null);
		return { cwd, sessionId: file?.isFile() ? hint : null };
	}
	return { cwd, sessionId: sessions.length === 1 ? sessions[0]! : null };
}

export function antigravityActiveConversation(log: string) {
	let id: string | null = null;
	for (const line of log.split("\n")) {
		const match =
			/^[I]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+server\.go:\d+\] Starting conversation update stream for ([0-9a-f-]+)\s*$/i.exec(
				line,
			);
		if (match?.[1] && ANTIGRAVITY_SESSION_ID.test(match[1])) id = match[1];
	}
	return id;
}

/** Only interactive and print sessions own a native conversation. */
export function nativeAntigravityProcess(args: string) {
	if (!antigravityIdent.matchProcess(args)) return false;
	const first = args.trim().split(/\s+/, 2)[1];
	return (
		!first ||
		!/^(?:acp|agentapi|agents?|changelog|help|install|mcp|mic-serve|models|plugins?|remote-control|update|--help|-h|--version)$/.test(
			first,
		)
	);
}

/** Verify an already-addressed host without enumerating unrelated processes. */
export async function nativeAntigravityPid(pid: number, run = exec) {
	if (
		!Number.isSafeInteger(pid) ||
		pid <= 1 ||
		(process.platform === "win32" && run === exec)
	)
		return false;
	const result = await run(
		process.platform === "darwin" ? "/bin/ps" : "ps",
		["-p", String(pid), "-o", "args="],
		{ timeoutMs: 2_000, maxBuffer: 128 * 1024, lane: "user" },
	);
	return result.ok && nativeAntigravityProcess(result.stdout.trim());
}

type PresenceOwner = { sessionId: string; observedAt: number };
type NativeProcess = ProcessInfo & {
	presence?: { sessionId: string; birth: string };
};

/** Fall back to exact lock owners when the shared argv snapshot is unavailable. */
export async function nativeAntigravityProcesses(
	snapshot = freshProcessSnapshot,
	run = exec,
	presenceOwners = antigravityPresenceOwners,
	knownPids: readonly number[] = [],
): Promise<{ processes: NativeProcess[]; partial?: true }> {
	const table = await snapshot();
	if (table)
		return {
			processes: [...table.values()].filter((p) =>
				nativeAntigravityProcess(p.args),
			),
		};
	const command = process.platform === "darwin" ? "/bin/ps" : "ps";
	const options = { timeoutMs: 5_000, maxBuffer: 4 * 1024 * 1024 };
	const exact = async (
		candidates: readonly string[],
		owners?: Map<number, PresenceOwner>,
	): Promise<NativeProcess[]> => {
		const rows = await run(
			command,
			[
				"-p",
				candidates.join(","),
				"-o",
				owners?.size ? "pid=,ppid=,lstart=,args=" : "pid=,ppid=,args=",
			],
			owners?.size
				? {
						...options,
						timeoutMs: 7_500,
						env: {
							PATH: process.env.PATH ?? "/usr/bin:/bin",
							TZ: "UTC",
							LC_ALL: "C",
						},
					}
				: options,
		);
		if (!rows.ok || !rows.stdout.trim()) throw processListError("argv", rows);
		return rows.stdout.split("\n").flatMap((line) => {
			const match = (
				owners?.size
					? /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+)$/
					: /^\s*(\d+)\s+(\d+)\s+(.+)$/
			).exec(line);
			if (!match) return [];
			const args = match[4] ?? match[3]!;
			if (!nativeAntigravityProcess(args)) return [];
			const pid = Number(match[1]);
			const owner = owners?.get(pid);
			const birth = match[4] ? match[3]!.replace(/\s+/g, " ") : null;
			// If the PID was reused after the lock read began, the new process
			// cannot inherit the old lock. ps timestamps have one-second precision.
			const startedAt = birth ? Date.parse(`${birth} UTC`) : NaN;
			if (owner && !(startedAt < Math.floor(owner.observedAt / 1000) * 1000))
				return [];
			return [
				{
					pid,
					ppid: Number(match[2]),
					args,
					...(owner && birth
						? { presence: { sessionId: owner.sessionId, birth } }
						: {}),
				},
			];
		});
	};
	const owners = await presenceOwners(run, knownPids);
	const narrow = [...new Set([...knownPids, ...owners.keys()])]
		.slice(0, 256)
		.map(String);
	if (narrow.length) {
		const processes = await exact(narrow, owners).catch(() => []);
		if (processes.length) return { processes, partial: true };
	}
	const names = await run(command, ["-axo", "pid=,comm="], options);
	if (!names.ok || !names.stdout.trim()) throw processListError("names", names);
	const candidates = names.stdout.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
		return match && basename(match[2]!) === "agy" ? [match[1]!] : [];
	});
	if (!candidates.length) return { processes: [] };
	if (candidates.length > 256)
		throw new Error("Antigravity process list has more than 256 candidates");
	return { processes: await exact(candidates) };
}

export async function antigravityPresenceOwners(
	run: typeof exec,
	knownPids: readonly number[],
	lane: Lane = "background",
): Promise<Map<number, PresenceOwner>> {
	const directory = await realpath(
		join(dirname(antigravityConversations()), "presence"),
	).catch(() => null);
	if (!directory) return new Map();
	const entries = await readdir(directory, { withFileTypes: true }).catch(
		() => [],
	);
	const files = entries
		.filter(
			(entry) =>
				entry.isFile() &&
				entry.name.endsWith(".lock") &&
				ANTIGRAVITY_SESSION_ID.test(basename(entry.name, ".lock")),
		)
		.slice(0, 256)
		.map((entry) => join(directory, entry.name));
	if (!files.length) return new Map();
	const look = async (pids: readonly number[]) => {
		const observedAt = Date.now();
		const result = await run(
			"lsof",
			[
				"-n",
				"-P",
				"-w",
				"-Fpn",
				...(pids.length ? ["-a", "-p", pids.slice(0, 256).join(",")] : []),
				"--",
				...files,
			],
			{ timeoutMs: 7_500, maxBuffer: 64 * 1024, lane },
		);
		if (result.timedOut || result.overflow)
			return new Map<number, PresenceOwner>();
		const owners = parseAntigravityPresenceOwners(result.stdout, files);
		return new Map(
			[...owners].map(([pid, sessionId]) => [pid, { sessionId, observedAt }]),
		);
	};
	if (knownPids.length) {
		const targeted = await look(knownPids);
		if (targeted.size) return targeted;
	}
	return look([]);
}

/** Only exact files selected from the native presence directory are eligible. */
export function parseAntigravityPresenceOwners(
	output: string,
	files: readonly string[],
) {
	const allowed = new Set(files);
	const owners = new Map<number, string | null>();
	let pid = 0;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) {
			pid = /^p\d{1,9}$/.test(line) ? Number(line.slice(1)) : 0;
			continue;
		}
		if (!pid || !line.startsWith("n") || !allowed.has(line.slice(1))) continue;
		const sessionId = basename(line.slice(1), ".lock");
		const previous = owners.get(pid);
		owners.set(
			pid,
			previous === undefined || previous === sessionId ? sessionId : null,
		);
	}
	return new Map(
		[...owners].flatMap(([pid, id]) => (id ? [[pid, id] as const] : [])),
	);
}

function processListError(stage: string, result: ExecResult) {
	// Process output contains user argv. Report only bounded failure facts.
	const reason = result.ok
		? "no rows"
		: result.timedOut
			? "timed out"
			: result.overflow
				? "output exceeded limit"
				: /permission denied|operation not permitted|EACCES|EPERM/i.test(
							result.error ?? "",
						)
					? "permission denied"
					: /resource temporarily unavailable|EAGAIN/i.test(result.error ?? "")
						? "resource unavailable"
						: result.code === null
							? "could not start or was killed"
							: `exit ${result.code}`;
	return new Error(
		`Antigravity process snapshot failed; targeted ps ${stage}: ${reason}`,
	);
}

export async function verifyAntigravityRoot(
	pid: number | null | undefined,
	root: string,
): Promise<boolean> {
	if (!ANTIGRAVITY_SESSION_ID.test(root)) return false;
	const directory = antigravityConversations();
	const dbExists = async () =>
		Boolean(
			(await lstat(join(directory, `${root}.db`)).catch(() => null))?.isFile(),
		);
	if (!pid || process.platform === "win32") {
		if (
			process.env.ANTIGRAVITY_CONVERSATION_ID === root &&
			process.env.ANTIGRAVITY_LS_ADDRESS
		)
			return await dbExists();
		return false;
	}
	const result = await execLsof(["-n", "-P", "-w", "-Ffn", "-p", String(pid)], {
		timeoutMs: 7_500,
		maxBuffer: 4 * 1024 * 1024,
		lane: "user",
	});
	const canonical = await realpath(dirname(directory)).catch(() =>
		dirname(directory),
	);
	const canonicalDir = join(canonical, basename(directory));
	if (result.ok || result.code === 1) {
		const { sessions, log, presence } = antigravityFiles(
			result.stdout,
			canonicalDir,
		);
		if (presence.includes(root)) return true;
		if (presence.length === 0 && sessions.includes(root)) return true;
		const { antigravityChildOf, antigravityChildParents } = await import(
			"./antigravity-children.ts"
		);
		if (
			presence.length === 1 &&
			(antigravityChildOf(canonicalDir, root, presence[0]!) ||
				antigravityChildParents(canonicalDir, root).has(presence[0]!))
		)
			return true;
		if (presence.length === 0 && sessions.length === 0 && log) {
			const hint = antigravityActiveConversation(
				await tailAsync(log, 512 * 1024).catch(() => ""),
			);
			if (
				hint &&
				(hint === root ||
					antigravityChildOf(canonicalDir, root, hint) ||
					antigravityChildParents(canonicalDir, root).has(hint))
			)
				return await dbExists();
		}
	}
	if (
		process.env.ANTIGRAVITY_CONVERSATION_ID === root &&
		process.env.ANTIGRAVITY_LS_ADDRESS
	)
		return await dbExists();
	return false;
}

export const antigravityIdent: HarnessIdent = {
	id: "antigravity",
	label: "Google Antigravity",
	matchProcess: (args) =>
		/(?:^|\/)agy(?=\s|$)/.test(args.split(/\s/, 1)[0] ?? ""),
	async currentSession(registration) {
		const { sessionId } = await antigravityProcess(
			registration.pid,
			false,
			"user",
		);
		return sessionId;
	},
	async onSessionReady({ sessionId }) {
		if (
			!sessionId ||
			process.env.ANTIGRAVITY_CONVERSATION_ID !== sessionId ||
			!process.env.ANTIGRAVITY_LS_ADDRESS
		)
			return;
		const { startNativeWake } = await import("../native-wake.ts");
		await startNativeWake("antigravity", sessionId, undefined, true);
	},
	async identify({ pid, sessionId, cwd, env }) {
		const found = await antigravityProcess(pid);
		const invoked = env.ANTIGRAVITY_CONVERSATION_ID;
		if (!sessionId && invoked && ANTIGRAVITY_SESSION_ID.test(invoked)) {
			if (found.sessionId && invoked !== found.sessionId) {
				const { antigravityChildOf } = await import(
					"./antigravity-children.ts"
				);
				const dir = antigravityConversations();
				if (antigravityChildOf(dir, invoked, found.sessionId))
					return { sessionId: invoked, cwd: found.cwd ?? cwd };
				if (!antigravityChildOf(dir, found.sessionId, invoked))
					throw new Error(
						"Antigravity did not verify this child conversation.",
					);
				return {
					sessionId: invoked,
					cwd: found.cwd ?? cwd,
					meta: { nativeRootSessionId: found.sessionId },
				};
			}
			if (!found.sessionId && env.ANTIGRAVITY_LS_ADDRESS && pid) {
				const file = await lstat(
					join(antigravityConversations(), `${invoked}.db`),
				).catch(() => null);
				if (file?.isFile())
					return { sessionId: invoked, cwd: found.cwd ?? cwd };
			}
		}
		return { sessionId: sessionId ?? found.sessionId, cwd: found.cwd ?? cwd };
	},
	lateSession: {
		async find(registration, exclude) {
			const { sessionId } = await antigravityProcess(
				registration.pid,
				false,
				"user",
			);
			return sessionId && !exclude.has(sessionId) ? sessionId : null;
		},
		async adopt(registration, sessionId) {
			registration.sessionId = sessionId;
		},
	},
};

/** A legacy MCP registered without a host PID. Its generation names the MCP client. */
export function legacyMcpGeneration(generation: string | undefined) {
	const match = /^(\d{1,9})\.([0-9a-z]{6,12})$/.exec(generation ?? "");
	const pid = Number(match?.[1]);
	const time = Number.parseInt(match?.[2] ?? "", 36);
	return pid > 1 && Number.isSafeInteger(time) ? { pid, time } : null;
}

export function legacyMcpMatchesBirth(generationTime: number, birth: number) {
	return (
		Number.isFinite(birth) &&
		generationTime >= birth &&
		generationTime - birth <= 30_000
	);
}

export async function antigravityMcpHost(
	generation: string | undefined,
	cwd: string,
	table: ReadonlyMap<number, ProcessInfo>,
) {
	const parsed = legacyMcpGeneration(generation);
	if (!parsed) return null;
	const child = table.get(parsed.pid);
	const command = child?.args.trim() ?? "";
	const newline = command.indexOf(" ");
	if (
		newline < 0 ||
		!/^(?:node|bun)(?:\.exe)?$/.test(basename(command.slice(0, newline)))
	)
		return null;
	if (command.slice(newline + 1) !== `${currentCli()} mcp`) return null;
	let parent = child;
	for (let depth = 0; depth < 16 && parent; depth++) {
		parent = table.get(parent.ppid);
		if (!parent || !antigravityIdent.matchProcess(parent.args)) continue;
		const [birth, actual] = await Promise.all([
			exec("ps", ["-p", String(parsed.pid), "-o", "lstart="], {
				timeoutMs: 1000,
				maxBuffer: 1024,
				lane: "background",
				env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
			}),
			antigravityProcess(parsed.pid),
		]);
		if (
			actual.cwd !== cwd ||
			!birth.ok ||
			!legacyMcpMatchesBirth(
				parsed.time,
				Date.parse(`${birth.stdout.trim()} UTC`),
			)
		)
			return null;
		return parent.pid;
	}
	return null;
}
