import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { execLsof } from "../processes.ts";
import { jsonLines } from "../transcripts/summary.ts";
import type { TranscriptSource } from "../transcripts/types.ts";
import { BoundedMap, headAsync, statAsync, tailAsync } from "../util.ts";
import { piAgentDir } from "./pi-paths.ts";
import { TtlMissCache } from "./shared.ts";
import type { HarnessDriver, SessionRef } from "./types.ts";

export function sessionFolderNames(cwd: string, home = homedir()): string[] {
	const forms = (p: string) => {
		const plain = p.replace(/^[\\/]+/, "").replace(/[\\/]/g, "-");
		const strict = plain.replace(/[^A-Za-z0-9_.-]/g, "-");
		const nodots = strict.replace(/\./g, "-");
		return [...new Set([plain, strict, nodots])];
	};
	const names = forms(cwd).map((d) => `--${d}--`);
	const base = home.replace(/[\\/]+$/, "");
	if (cwd === home || cwd === base) names.push("-");
	else if (cwd.startsWith(`${base}/`) || cwd.startsWith(`${base}\\`))
		for (const d of forms(cwd.slice(base.length))) names.push(`-${d}`);
	return [...new Set(names)];
}

export type OpenFiles = ((pid: number) => Promise<string[]>) & {
	/** One read for several processes, or null when the output is incomplete. */
	many?: (pids: number[]) => Promise<Map<number, string[]> | null>;
};

async function lsofFiles(pids: number[]) {
	const files = new Map<number, string[]>();
	if (process.platform === "win32") return files;
	// lsof exits 1 when one of the processes is gone, but still lists the others.
	const r = await execLsof(["-n", "-P", "-w", "-Fpn", "-p", pids.join(",")], {
		timeoutMs: 3000,
		maxBuffer: 4 * 1024 * 1024,
		lane: "background",
	});
	if (r.timedOut || r.overflow) return null;
	let list: string[] = [];
	for (const line of r.stdout.split("\n")) {
		if (line.startsWith("p")) {
			list = [];
			files.set(Number(line.slice(1)), list);
		} else if (line.startsWith("n/")) list.push(line.slice(1));
	}
	return files;
}

const lsofOpenFiles: OpenFiles = async (pid) => {
	const files = await lsofFiles([pid]);
	if (!files) throw new Error("lsof output is incomplete");
	return files.get(pid) ?? [];
};
lsofOpenFiles.many = lsofFiles;

export const openFilesSource: { fn: OpenFiles } = { fn: lsofOpenFiles };

const PID_CACHE_MS = 5000;
const openByPid = new TtlMissCache<
	number,
	{ list: OpenFiles; files: Promise<string[] | null> }
>(PID_CACHE_MS, 1000);

// Callers ask for one agent at a time in a loop. A miss also reads the other
// processes asked for lately, so a pass over all agents starts one lsof.
const BATCH_RECENT_MS = 2 * 60_000;
const BATCH_MAX = 200;
const askedAt = new BoundedMap<number, number>(1000);

function readBatch(pid: number, openFiles: OpenFiles) {
	const now = Date.now();
	const pids = [pid];
	for (const [other, at] of askedAt) {
		if (now - at > BATCH_RECENT_MS) askedAt.delete(other);
		else if (
			other !== pid &&
			pids.length < BATCH_MAX &&
			openByPid.get(other)?.list !== openFiles
		)
			pids.push(other);
	}
	const read =
		openFiles.many && pids.length > 1
			? openFiles.many(pids).catch(() => null)
			: Promise.resolve(null);
	return { pids, read };
}

async function cachedOpenFiles(
	pid: number,
	openFiles: OpenFiles,
): Promise<string[]> {
	let hit = openByPid.get(pid);
	if (!hit || hit.list !== openFiles) {
		if (openFiles.many) {
			const { pids, read } = readBatch(pid, openFiles);
			for (const p of pids)
				openByPid.set(p, {
					list: openFiles,
					files: read.then((all) => (all ? (all.get(p) ?? []) : null)),
				});
			hit = openByPid.get(pid)!;
		} else {
			hit = { list: openFiles, files: openFiles(pid).catch(() => null) };
			openByPid.set(pid, hit);
		}
	}
	askedAt.set(pid, Date.now());
	const files = await hit.files;
	if (files) return files;
	// The batch was cut short or there was none. Never keep an incomplete list: an
	// empty one makes the caller guess the newest transcript in the folder.
	const latest = openByPid.get(pid);
	if (latest && latest !== hit) return (await latest.files) ?? [];
	const single = {
		list: openFiles,
		files: openFiles(pid).catch(() => null),
	};
	openByPid.set(pid, single);
	const alone = await single.files;
	if (!alone && openByPid.get(pid) === single) openByPid.delete(pid);
	return alone ?? [];
}

function primarySessionFile(path: string, root: string) {
	return path.endsWith(".jsonl") && dirname(dirname(path)) === root;
}

export async function openSessionFile(
	dir: ".omp" | ".pi",
	pid: number,
	home = homedir(),
	openFiles: OpenFiles = openFilesSource.fn,
): Promise<string | null> {
	const root = join(
		piAgentDir(dir === ".omp" ? "omp" : "pi", home),
		"sessions",
	);
	let file: string | null = null;
	let newest = -1;
	for (const path of await cachedOpenFiles(pid, openFiles)) {
		if (!primarySessionFile(path, root)) continue;
		const t = (await stat(path).catch(() => null))?.mtimeMs ?? -1;
		if (t > newest) {
			newest = t;
			file = path;
		}
	}
	return file;
}

export function hostSessionId(agent: SessionRef): string | null {
	if (agent.sessionId) return agent.sessionId;
	const key = agent.meta?.resumeKey;
	const colon = key?.indexOf(":") ?? -1;
	return key && colon >= 0 && colon < key.length - 1
		? key.slice(colon + 1)
		: null;
}

const byId = new BoundedMap<string, string>(1000);

async function isFile(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null))?.isFile() ?? false;
}

export async function piSessionFileById(
	dir: ".omp" | ".pi",
	cwd: string | null,
	sessionId: string,
	home = homedir(),
): Promise<string | null> {
	const root = join(
		piAgentDir(dir === ".omp" ? "omp" : "pi", home),
		"sessions",
	);
	const cached = byId.get(`${root}\0${sessionId}`);
	if (cached && (await isFile(cached))) return cached;
	const suffix = `_${sessionId}.jsonl`;
	const look = async (folder: string) => {
		try {
			const f = (await readdir(folder)).find((n) => n.endsWith(suffix));
			return f ? join(folder, f) : null;
		} catch {
			return null;
		}
	};
	const first = cwd ? sessionFolderNames(cwd, home) : [];
	let found: string | null = null;
	for (const name of first) found ??= await look(join(root, name));
	if (!found) {
		let all: string[] = [];
		try {
			all = await readdir(root);
		} catch {}
		for (const name of all) {
			if (first.includes(name)) continue;
			found = await look(join(root, name));
			if (found) break;
		}
	}
	if (found) {
		byId.set(`${root}\0${sessionId}`, found);
	}
	return found;
}

export async function piSessionFile(
	dir: ".omp" | ".pi",
	cwd: string | null,
	sessionId: string | null = null,
	home = homedir(),
): Promise<string | null> {
	if (sessionId) {
		const file = await piSessionFileById(dir, cwd, sessionId, home);
		if (file) return file;
	}
	if (!cwd) return null;
	const root = join(
		piAgentDir(dir === ".omp" ? "omp" : "pi", home),
		"sessions",
	);
	let newest: { file: string; t: number } | null = null;
	for (const name of sessionFolderNames(cwd, home)) {
		const folder = join(root, name);
		try {
			for (const f of await readdir(folder)) {
				if (!f.endsWith(".jsonl")) continue;
				const t = (await stat(join(folder, f))).mtimeMs;
				if (!newest || t > newest.t) newest = { file: join(folder, f), t };
			}
		} catch {}
	}
	return newest?.file ?? null;
}

const PI_STYLE = { pi: ".pi", omp: ".omp" } as const;

const sessionUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function readNativeJournal(file: string, id: string) {
	let name: string | undefined;
	const first = (await headAsync(file, 128 * 1024)).split("\n", 2).join("\n");
	for (const row of jsonLines(first)) {
		if (row?.type === "title" && typeof row.title === "string")
			name = row.title.trim().slice(0, 200);
		if (
			row?.type === "session" &&
			row.id === id &&
			typeof row.cwd === "string" &&
			isAbsolute(row.cwd)
		) {
			const stamp = await statAsync(file);
			if (stamp)
				return {
					cwd: row.cwd,
					lastSeen: stamp.mtimeMs,
					sessionFile: file,
					...(name ? { name } : {}),
				};
		}
	}
	return null;
}

export async function activeOmpKey(
	pid: number,
	extensionFile?: string,
	fresh = false,
) {
	const root = join(
		piAgentDir("omp", process.env.HOME || homedir()),
		"sessions",
	);
	const files = fresh
		? await openFilesSource.fn(pid).catch(() => [])
		: await cachedOpenFiles(pid, openFilesSource.fn);
	const held = [...new Set(files)].filter((path) =>
		primarySessionFile(path, root),
	);
	const file = held.length === 1 ? held[0] : extensionFile;
	if (
		!file ||
		!primarySessionFile(file, root) ||
		(held.length > 1 && !held.includes(file))
	)
		return null;
	const resolvedRoot = await realpath(root).catch(() => null);
	if (
		!resolvedRoot ||
		(await realpath(file).catch(() => null)) !==
			join(resolvedRoot, basename(dirname(file)), basename(file))
	)
		return null;
	const id = basename(file, ".jsonl").split("_").pop() || "";
	return sessionUuid.test(id) && (await readNativeJournal(file, id))
		? `omp:${id}`
		: null;
}

export function piStyleResume(
	harness: keyof typeof PI_STYLE,
): Pick<HarnessDriver, "readSession" | "nativeResume"> {
	const valid = (id: string) => sessionUuid.test(id);
	return {
		nativeResume: {
			valid,
			args: (_id, session) =>
				session.sessionFile
					? [harness, "--session", session.sessionFile]
					: null,
		},
		async readSession(id) {
			if (!valid(id)) return null;
			const file = await piSessionFileById(
				PI_STYLE[harness],
				null,
				id,
				process.env.HOME || homedir(),
			);
			return file ? readNativeJournal(file, id) : null;
		},
	};
}

export async function locatePiStyle(
	harness: keyof typeof PI_STYLE,
	agent: SessionRef,
	home = process.env.HOME || homedir(),
	openFiles: OpenFiles = openFilesSource.fn,
	exactOnly = false,
): Promise<TranscriptSource | null> {
	const other = harness === "pi" ? "omp" : "pi";
	const harnesses = [harness, other] as const;
	const source = (
		h: keyof typeof PI_STYLE,
		path: string,
		guess = false,
	): TranscriptSource => ({
		kind: "file",
		path,
		...(h === "omp" ? { headerLine: true } : {}),
		...(guess ? { guess: true } : {}),
	});
	const id = hostSessionId(agent);
	if (!agent.sessionId && agent.pid) {
		const paths = new Set(await cachedOpenFiles(agent.pid, openFiles));
		const seen = new Set<string>();
		const held = harnesses.flatMap((h) => {
			const root = join(piAgentDir(h, home), "sessions");
			if (seen.has(root)) return [];
			seen.add(root);
			return [...paths]
				.filter((path) => primarySessionFile(path, root))
				.map((path) => ({ h, path }));
		});
		if (held.length > 0) {
			const exact =
				held.length === 1
					? held
					: held.filter(({ path }) => id && path.endsWith(`_${id}.jsonl`));
			const match = exact.length === 1 ? exact[0] : undefined;
			if (match && (await isFile(match.path)))
				return source(match.h, match.path);
			if (exactOnly) return null;
		}
	}
	if (id) {
		for (const h of harnesses) {
			const file = await piSessionFileById(PI_STYLE[h], agent.cwd, id, home);
			if (file) return source(h, file);
		}
	}
	if (exactOnly) return null;
	if (agent.pid) {
		for (const h of harnesses) {
			const file = await openSessionFile(
				PI_STYLE[h],
				agent.pid,
				home,
				openFiles,
			);
			if (file) return source(h, file);
		}
	}
	const file = await piSessionFile(PI_STYLE[harness], agent.cwd, null, home);
	return file ? source(harness, file, true) : null;
}

export async function piSessionLog(
	harness: keyof typeof PI_STYLE,
	agent: SessionRef,
): Promise<string> {
	const source = await locatePiStyle(harness, agent);
	return source?.kind === "file" ? tailAsync(source.path, 512 * 1024) : "";
}
