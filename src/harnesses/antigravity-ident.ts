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

const norm = (p: string) => p.replaceAll("\\", "/");
const psBin = () => (process.platform === "darwin" ? "/bin/ps" : "ps");
const childrenMod = () => import("./antigravity-children.ts");
const isDbFile = async (dir: string, id: string) =>
	Boolean((await lstat(join(dir, `${id}.db`)).catch(() => null))?.isFile());

function* lsofEntries(output: string) {
	let fd = "";
	for (const line of output.split("\n")) {
		if (line.startsWith("f")) fd = line.slice(1);
		else if (/^n(?:\/|[A-Za-z]:[\\/])/.test(line))
			yield { fd, path: norm(line.slice(1)) };
	}
}

const isLogPath = (path: string, logDir: string) =>
	posix.dirname(path) === logDir &&
	/^cli-\d{8}_\d{6}\.log$/.test(posix.basename(path));

export function antigravityFiles(output: string, directory: string) {
	const dir = norm(directory);
	const root = posix.dirname(dir);
	let cwd: string | null = null;
	const sessions = new Set<string>();
	const logs = new Set<string>();
	const presence = new Set<string>();
	const stores = new Set<string>();
	const presenceDir = posix.join(root, "presence");
	const logDir = posix.join(root, "log");
	for (const { fd, path } of lsofEntries(output)) {
		if (fd === "cwd") cwd = path;
		if (!/^\d+$/.test(fd)) continue;
		if (isLogPath(path, logDir)) logs.add(path);
		const folder = posix.dirname(path);
		const store = posix.dirname(folder);
		const base = posix.basename(folder);
		if (
			store.endsWith("/.gemini/antigravity-cli") &&
			((base === "presence" &&
				path.endsWith(".lock") &&
				ANTIGRAVITY_SESSION_ID.test(posix.basename(path, ".lock"))) ||
				(base === "conversations" &&
					path.endsWith(".db") &&
					ANTIGRAVITY_SESSION_ID.test(posix.basename(path, ".db"))))
		)
			stores.add(store);
		if (folder === presenceDir && path.endsWith(".lock")) {
			const id = posix.basename(path, ".lock");
			if (ANTIGRAVITY_SESSION_ID.test(id)) presence.add(id);
		}
		if (folder === dir && path.endsWith(".db")) {
			const id = posix.basename(path, ".db");
			if (ANTIGRAVITY_SESSION_ID.test(id)) sessions.add(id);
		}
	}
	return {
		cwd,
		sessions: [...sessions],
		presence: [...presence],
		log: antigravityLogCandidates(output, directory)[0] ?? null,
		...(stores.size === 1 &&
			!stores.has(root) &&
			logs.size === 0 && { foreignStore: true }),
	};
}

export function antigravityLogCandidates(
	output: string,
	directory: string,
): string[] {
	const logDir = posix.join(posix.dirname(norm(directory)), "log");
	const stdioLogs = new Set<string>();
	const otherLogs = new Set<string>();
	for (const { fd, path } of lsofEntries(output)) {
		if (/^\d+$/.test(fd) && isLogPath(path, logDir))
			(fd === "1" || fd === "2" ? stdioLogs : otherLogs).add(path);
	}
	const sortNew = (s: Set<string>) =>
		[...s].sort((a, b) => posix.basename(b).localeCompare(posix.basename(a)));
	return [...new Set([...sortNew(stdioLogs), ...sortNew(otherLogs)])];
}

async function canonicalDirectory() {
	const d = antigravityConversations();
	const c = await realpath(dirname(d)).catch(() => dirname(d));
	return join(c, basename(d));
}

function runLsof(pids: number[], timeoutMs: number, lane: Lane) {
	return execLsof(["-n", "-P", "-w", "-Ffn", "-p", pids.join(",")], {
		timeoutMs,
		maxBuffer: Math.min(8, pids.length) * 4 * 1024 * 1024,
		lane,
	});
}

type LsofWaiter = { pid: number; resolve: (r: ExecResult) => void };
const lsofQueue = new Map<number, LsofWaiter[]>();

/**
 * One `lsof` for every process asked for in the same turn. It costs about the
 * same for many processes as for one, and a scan asks for each agent.
 */
function sharedLsof(pid: number, timeoutMs: number): Promise<ExecResult> {
	return new Promise((resolve) => {
		const queued = lsofQueue.get(timeoutMs);
		if (queued) {
			queued.push({ pid, resolve });
			return;
		}
		lsofQueue.set(timeoutMs, [{ pid, resolve }]);
		queueMicrotask(() => {
			const batch = lsofQueue.get(timeoutMs) ?? [];
			lsofQueue.delete(timeoutMs);
			void answerLsof(batch, timeoutMs);
		});
	});
}

async function answerLsof(batch: LsofWaiter[], timeoutMs: number) {
	const alone = (w: LsofWaiter) =>
		runLsof([w.pid], timeoutMs, "background").then(w.resolve);
	if (batch.length === 1) return alone(batch[0]!);
	const pids = [...new Set(batch.map((w) => w.pid))];
	const all = await runLsof(pids, timeoutMs, "background");
	// One stuck process must not hide the others.
	if (all.timedOut || all.overflow || (!all.ok && all.code !== 1)) {
		await Promise.all(batch.map(alone));
		return;
	}
	const sections = lsofSections(all.stdout);
	for (const { pid, resolve } of batch) {
		const stdout = sections.get(pid);
		resolve(
			stdout === undefined
				? { ...all, ok: false, code: 1, stdout: "" }
				: { ...all, ok: true, code: 0, stdout },
		);
	}
}

export function lsofSections(output: string) {
	const sections = new Map<number, string>();
	for (const part of output.split(/^(?=p\d+$)/m)) {
		const pid = /^p(\d+)$/m.exec(part)?.[1];
		if (pid) sections.set(Number(pid), part);
	}
	return sections;
}

export async function antigravityProcess(
	pid: number | null,
	requirePresence = false,
	lane: Lane = "background",
) {
	if (!pid || process.platform === "win32")
		return { cwd: null, sessionId: null };
	const timeoutMs = requirePresence ? 7_500 : 3000;
	const res = await (lane === "background"
		? sharedLsof(pid, timeoutMs)
		: runLsof([pid], timeoutMs, lane));
	if (
		(requirePresence || lane === "user") &&
		(res.timedOut || res.overflow || (!res.ok && res.code !== 1))
	)
		return { cwd: null, sessionId: null };
	return antigravitySession(
		res.stdout,
		await canonicalDirectory(),
		requirePresence,
	);
}

async function antigravityLogHint(
	descriptors: string,
	directory: string,
): Promise<string | null> {
	for (const candidate of antigravityLogCandidates(descriptors, directory)) {
		const hint = antigravityActiveConversation(
			await tailAsync(candidate, 512 * 1024).catch(() => ""),
		);
		if (hint) return hint;
	}
	return null;
}

export async function antigravitySession(
	descriptors: string,
	directory: string,
	requirePresence = false,
) {
	const { cwd, sessions, presence, foreignStore } = antigravityFiles(
		descriptors,
		directory,
	);
	if (foreignStore && !sessions.length && !presence.length)
		return { cwd, sessionId: null, foreignStore };
	if (presence.length)
		return { cwd, sessionId: presence.length === 1 ? presence[0]! : null };
	if (requirePresence) return { cwd, sessionId: null };
	const hint = await antigravityLogHint(descriptors, directory);
	if (hint) {
		if (sessions.length) {
			const { antigravityChildOf, antigravityChildParents } =
				await childrenMod();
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
		const { antigravityRootOf } = await childrenMod();
		const resolved = antigravityRootOf(directory, hint) ?? hint;
		return {
			cwd,
			sessionId: (await isDbFile(directory, resolved)) ? resolved : null,
		};
	}
	return { cwd, sessionId: sessions.length === 1 ? sessions[0]! : null };
}

export function antigravityActiveConversation(log: string) {
	let id: string | null = null;
	let fallback: string | null = null;
	const streamRe =
		/^I\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+server\.go:\d+\] Starting conversation update stream for ([0-9a-f-]+)\s*$/i;
	const activityRe =
		/^I\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+(?:server|conversation_manager)\.go:\d+\] (?:Forwarding user message to|Sending user message to|Tool confirmation for) conversation ([0-9a-f-]+)\b/i;
	for (const line of log.split("\n")) {
		const m = streamRe.exec(line);
		if (m?.[1] && ANTIGRAVITY_SESSION_ID.test(m[1])) {
			id = m[1];
			continue;
		}
		if (!id) {
			const f = activityRe.exec(line);
			if (f?.[1] && ANTIGRAVITY_SESSION_ID.test(f[1])) fallback = f[1];
		}
	}
	return id ?? fallback;
}

const NON_INTERACTIVE =
	/^(?:acp|agentapi|agents?|changelog|help|install|mcp|mic-serve|models|plugins?|remote-control|server|update|--help|-h|--version)$/;

const VALUE_GLOBAL_FLAGS = new Set([
	"--log-file",
	"--config-dir",
	"--app-data-dir",
]);

function antigravitySubcommand(args: string): string | null {
	const tokens = args.trim().split(/\s+/);
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok === "--help" || tok === "-h" || tok === "--version") return tok;
		if (tok === "--" || tok === "-i" || tok === "--prompt") return null;
		if (tok.startsWith("-")) {
			if (VALUE_GLOBAL_FLAGS.has(tok)) i++;
			continue;
		}
		return tok;
	}
	return null;
}

export function nativeAntigravityProcess(args: string) {
	if (!antigravityIdent.matchProcess(args)) return false;
	const sub = antigravitySubcommand(args);
	return !sub || !NON_INTERACTIVE.test(sub);
}

export function antigravityServerProcess(args: string) {
	return (
		antigravityIdent.matchProcess(args) &&
		antigravitySubcommand(args) === "server"
	);
}

async function matchAntigravityPid(
	pid: number,
	predicate: (args: string) => boolean,
	run = exec,
) {
	if (
		!Number.isSafeInteger(pid) ||
		pid <= 1 ||
		(process.platform === "win32" && run === exec)
	)
		return false;
	const r = await run(psBin(), ["-p", String(pid), "-o", "args="], {
		timeoutMs: 2_000,
		maxBuffer: 128 * 1024,
		lane: "user",
	});
	return r.ok && predicate(r.stdout.trim());
}

export function nativeAntigravityPid(pid: number, run = exec) {
	return matchAntigravityPid(pid, nativeAntigravityProcess, run);
}

export function antigravityServerPid(pid: number, run = exec) {
	return matchAntigravityPid(pid, antigravityServerProcess, run);
}

export async function findAntigravityClient(
	sessionId: string,
	owns: (root: string) => boolean,
	directory = antigravityConversations(),
): Promise<{ pid: number; cwd: string; sessionId: string } | null> {
	if (process.platform === "win32") return null;
	const { processes } = await nativeAntigravityProcesses();
	if (!processes.length) return null;
	const pids = processes.map((p) => p.pid);
	let sections: Map<number, string>;
	const all = await runLsof(pids, 7_500, "user");
	if (all.timedOut || all.overflow || (!all.ok && all.code !== 1)) {
		sections = new Map();
		await Promise.all(
			pids.map(async (pid) => {
				const one = await runLsof([pid], 7_500, "user");
				if (one.ok || one.code === 1) sections.set(pid, one.stdout);
			}),
		);
	} else {
		sections = lsofSections(all.stdout);
	}
	const canon = await canonicalDirectory();
	const { antigravityChildOf } = await childrenMod();
	const matches: Array<{ pid: number; cwd: string; sessionId: string }> = [];
	for (const { pid } of processes) {
		const stdout = sections.get(pid);
		if (!stdout) continue;
		const actual = await antigravitySession(stdout, canon, false);
		if (
			actual.sessionId &&
			actual.cwd &&
			(owns(actual.sessionId) ||
				antigravityChildOf(directory, sessionId, actual.sessionId))
		)
			matches.push({ pid, cwd: actual.cwd, sessionId: actual.sessionId });
	}
	return matches.length === 1 ? matches[0]! : null;
}

type PresenceOwner = { sessionId: string; observedAt: number };
type NativeProcess = ProcessInfo & {
	presence?: { sessionId: string; birth: string };
};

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
	const cmd = psBin();
	const opts = { timeoutMs: 5_000, maxBuffer: 4 * 1024 * 1024 };
	const exact = async (
		candidates: readonly string[],
		owners?: Map<number, PresenceOwner>,
	): Promise<NativeProcess[]> => {
		const hasOwners = Boolean(owners?.size);
		const cols = hasOwners ? "pid=,ppid=,lstart=,args=" : "pid=,ppid=,args=";
		const rows = await run(
			cmd,
			["-p", candidates.join(","), "-o", cols],
			hasOwners
				? {
						...opts,
						timeoutMs: 7_500,
						env: {
							PATH: process.env.PATH ?? "/usr/bin:/bin",
							TZ: "UTC",
							LC_ALL: "C",
						},
					}
				: opts,
		);
		if (!rows.ok || !rows.stdout.trim()) throw processListError("argv", rows);
		const re = hasOwners
			? /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+)$/
			: /^\s*(\d+)\s+(\d+)\s+(.+)$/;
		return rows.stdout.split("\n").flatMap((line) => {
			const m = re.exec(line);
			if (!m) return [];
			const args = m[4] ?? m[3]!;
			if (!nativeAntigravityProcess(args)) return [];
			const pid = Number(m[1]);
			const owner = owners?.get(pid);
			const birth = m[4] ? m[3]!.replace(/\s+/g, " ") : null;
			const startedAt = birth ? Date.parse(`${birth} UTC`) : NaN;
			if (owner && !(startedAt < Math.floor(owner.observedAt / 1000) * 1000))
				return [];
			return [
				{
					pid,
					ppid: Number(m[2]),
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
	const names = await run(cmd, ["-axo", "pid=,comm="], opts);
	if (!names.ok || !names.stdout.trim()) throw processListError("names", names);
	const candidates = names.stdout.split("\n").flatMap((line) => {
		const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
		return m && basename(m[2]!) === "agy" ? [m[1]!] : [];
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
	const dir = await realpath(
		join(dirname(antigravityConversations()), "presence"),
	).catch(() => null);
	if (!dir) return new Map();
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const files = entries
		.filter(
			(e) =>
				e.isFile() &&
				e.name.endsWith(".lock") &&
				ANTIGRAVITY_SESSION_ID.test(basename(e.name, ".lock")),
		)
		.slice(0, 256)
		.map((e) => join(dir, e.name));
	if (!files.length) return new Map();
	const look = async (pids: readonly number[]) => {
		const observedAt = Date.now();
		const r = await run(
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
		if (r.timedOut || r.overflow) return new Map<number, PresenceOwner>();
		const owners = parseAntigravityPresenceOwners(r.stdout, files);
		return new Map(
			[...owners].map(([pid, sessionId]) => [pid, { sessionId, observedAt }]),
		);
	};
	if (knownPids.length) {
		const hit = await look(knownPids);
		if (hit.size) return hit;
	}
	return look([]);
}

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
		const id = basename(line.slice(1), ".lock");
		const prev = owners.get(pid);
		owners.set(pid, prev === undefined || prev === id ? id : null);
	}
	return new Map(
		[...owners].flatMap(([p, id]) => (id ? [[p, id] as const] : [])),
	);
}

function processListError(stage: string, res: ExecResult) {
	const err = res.error ?? "";
	const reason = res.ok
		? "no rows"
		: res.timedOut
			? "timed out"
			: res.overflow
				? "output exceeded limit"
				: /permission denied|operation not permitted|EACCES|EPERM/i.test(err)
					? "permission denied"
					: /resource temporarily unavailable|EAGAIN/i.test(err)
						? "resource unavailable"
						: res.code === null
							? "could not start or was killed"
							: `exit ${res.code}`;
	return new Error(
		`Antigravity process snapshot failed; targeted ps ${stage}: ${reason}`,
	);
}

const hasEnvRoot = (root: string) =>
	process.env.ANTIGRAVITY_CONVERSATION_ID === root &&
	Boolean(process.env.ANTIGRAVITY_LS_ADDRESS);

export async function verifyAntigravityRoot(
	pid: number | null | undefined,
	root: string,
): Promise<boolean> {
	if (!ANTIGRAVITY_SESSION_ID.test(root)) return false;
	const dir = antigravityConversations();
	if (!pid || process.platform === "win32")
		return hasEnvRoot(root) ? isDbFile(dir, root) : false;
	const res = await runLsof([pid], 7_500, "user");
	const canon = await canonicalDirectory();
	if (res.ok || res.code === 1) {
		const { sessions, presence } = antigravityFiles(res.stdout, canon);
		if (presence.includes(root)) return true;
		if (!presence.length && sessions.includes(root)) return true;
		const { antigravityChildOf, antigravityChildParents, antigravityRootOf } =
			await childrenMod();
		const related = (id: string) =>
			antigravityChildOf(canon, root, id) ||
			antigravityChildParents(canon, root).has(id);
		if (presence.length === 1 && related(presence[0]!)) return true;
		if (!presence.length && !sessions.length) {
			const hint = await antigravityLogHint(res.stdout, canon);
			if (
				hint &&
				(hint === root ||
					related(hint) ||
					antigravityRootOf(canon, hint) === root)
			)
				return isDbFile(dir, root);
		}
	}
	return hasEnvRoot(root) ? isDbFile(dir, root) : false;
}

export const antigravityIdent: HarnessIdent = {
	id: "antigravity",
	label: "Google Antigravity",
	matchProcess: (args) =>
		/(?:^|\/)agy(?=\s|$)/.test(args.split(/\s/, 1)[0] ?? ""),
	async currentSession(reg) {
		return (await antigravityProcess(reg.pid, false, "user")).sessionId;
	},
	async onSessionReady({ sessionId }) {
		if (!sessionId || !hasEnvRoot(sessionId)) return;
		const { startNativeWake } = await import("./native-wake.ts");
		await startNativeWake("antigravity", sessionId, undefined, true);
	},
	async identify({ pid, sessionId, cwd, env }) {
		const invoked = env.ANTIGRAVITY_CONVERSATION_ID;
		if (pid && (await antigravityServerPid(pid))) {
			const meta: Record<string, string> = { antigravityServer: "1" };
			if (
				!sessionId &&
				invoked &&
				ANTIGRAVITY_SESSION_ID.test(invoked) &&
				env.ANTIGRAVITY_LS_ADDRESS &&
				(await isDbFile(antigravityConversations(), invoked))
			) {
				const { antigravityRootOf } = await childrenMod();
				const root = antigravityRootOf(antigravityConversations(), invoked);
				if (root) meta.nativeRootSessionId = root;
				return { sessionId: invoked, cwd, meta };
			}
			return { sessionId: sessionId ?? null, cwd, meta };
		}
		const found = await antigravityProcess(pid);
		if (!sessionId && invoked && ANTIGRAVITY_SESSION_ID.test(invoked)) {
			if (found.sessionId && invoked !== found.sessionId) {
				const { antigravityChildOf } = await childrenMod();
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
			if (
				!found.sessionId &&
				env.ANTIGRAVITY_LS_ADDRESS &&
				pid &&
				(await isDbFile(antigravityConversations(), invoked))
			)
				return { sessionId: invoked, cwd: found.cwd ?? cwd };
		}
		return { sessionId: sessionId ?? found.sessionId, cwd: found.cwd ?? cwd };
	},
	lateSession: {
		async find(reg, exclude) {
			const { sessionId } = await antigravityProcess(reg.pid, false, "user");
			return sessionId && !exclude.has(sessionId) ? sessionId : null;
		},
		async adopt(reg, sessionId) {
			reg.sessionId = sessionId;
		},
	},
};

export function legacyMcpGeneration(generation: string | undefined) {
	const m = /^(\d{1,9})\.([0-9a-z]{6,12})$/.exec(generation ?? "");
	const pid = Number(m?.[1]);
	const time = Number.parseInt(m?.[2] ?? "", 36);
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
	const cmd = child?.args.trim() ?? "";
	const sp = cmd.indexOf(" ");
	if (
		sp < 0 ||
		!/^(?:node|bun)(?:\.exe)?$/.test(basename(cmd.slice(0, sp))) ||
		cmd.slice(sp + 1) !== `${currentCli()} mcp`
	)
		return null;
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
