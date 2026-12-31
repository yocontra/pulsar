import { readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { lazyCrypto } from "../lazy.ts";
import {
	execLsof,
	freshProcessSnapshot,
	type ProcessInfo,
	processSnapshot,
} from "../processes.ts";
import { jsonAction, skillFor } from "../setup-kit/actions.ts";
import { exists, getPath, readJsonc, which } from "../setup-kit/files.ts";
import { type Agent, deliverNow, isFolderGuess } from "../types.ts";
import { BoundedMap, headAsync, statAsync } from "../util.ts";
import { listOpencodeSubagents } from "./more-subagents.ts";
import {
	opencodeGet,
	opencodeRequest,
	opencodeServiceRunning,
} from "./opencode-api.ts";
import { opencodeIdent } from "./opencode-ident.ts";
import { opencodePending, opencodeReply } from "./opencode-interactions.ts";
import {
	listArchivedOpencodeChildren,
	nativeOpencodeId,
	opencodeActivity,
	opencodeTranscript,
	readOpencodeSession,
	searchOpencodeSessions,
} from "./opencode-transcript.ts";
import { StatCache } from "./shared.ts";
import type { HarnessDriver, Scanned } from "./types.ts";

async function opencodeMessages(sessionId: string): Promise<unknown[]> {
	const table = await processSnapshot();
	if (!opencodeServiceRunning(table)) return [];
	const list = await opencodeGet<unknown[]>(
		table,
		`/api/session/${encodeURIComponent(sessionId)}/message`,
	);
	return Array.isArray(list) ? list : [];
}

interface SessionInfo {
	id?: string;
	directory?: string;
	location?: { directory?: string };
	title?: string;
	parentID?: string | null;
	model?: { id?: string };
	time?: { created?: number; updated?: number };
}

const NOT_TUI = new Set([
	"attach",
	"service",
	"serve",
	"api",
	"run",
	"mcp",
	"auth",
	"models",
	"upgrade",
	"uninstall",
	"web",
	"export",
	"import",
	"stats",
	"debug",
	"acp",
	"github",
	"agent",
	"session",
	"completion",
	"--version",
	"-v",
	"--help",
	"-h",
]);

export function opencodeTuis(table: Map<number, ProcessInfo>): ProcessInfo[] {
	return [...table.values()].filter((p) => isOpenCodeTui(p.args));
}

export function isOpenCodeTui(args: string): boolean {
	if (!opencodeIdent.matchProcess(args)) return false;
	const argv = args.split(/\s+/);
	return (
		!NOT_TUI.has(argv[1] ?? "") &&
		!argv.some(
			(arg) =>
				arg === "--standalone" ||
				arg === "--server" ||
				arg.startsWith("--server="),
		)
	);
}

const cwdCache = new Map<number, string | null>();
async function processCwds(
	pids: number[],
): Promise<Map<number, string | null>> {
	let want = pids.filter((p) => !cwdCache.has(p));
	if (want.length > 0 && process.platform === "linux") {
		const read = await Promise.all(
			want.map((pid) => readlink(`/proc/${pid}/cwd`).catch(() => null)),
		);
		want.forEach((pid, i) => {
			if (read[i]) cwdCache.set(pid, read[i]);
		});
		want = want.filter((_, i) => !read[i]);
	}
	if (want.length > 0) {
		const args = ["-a", "-d", "cwd", "-Fpn", "-p", want.join(",")];
		const r = await execLsof(args, { timeoutMs: 4000 });
		let pid = 0;
		for (const line of r.stdout.split("\n")) {
			if (line.startsWith("p")) pid = Number(line.slice(1));
			else if (line.startsWith("n") && pid) cwdCache.set(pid, line.slice(1));
		}
	}
	if (cwdCache.size > 500) {
		for (const pid of cwdCache.keys())
			if (!pids.includes(pid)) cwdCache.delete(pid);
	}
	return new Map(pids.map((p) => [p, cwdCache.get(p) ?? null]));
}

const dirOf = (info: SessionInfo | null) =>
	info?.location?.directory ?? info?.directory ?? null;

function requestedTab(args: string): string | null {
	const argv = args.split(/\s+/);
	const flag = argv.findIndex((arg) => arg === "--session" || arg === "-s");
	const id = flag > 0 ? argv[flag + 1] : undefined;
	return id && nativeOpencodeId(id) ? id : null;
}

const soleTabsCache = new StatCache<Map<string, string>>(4);

async function soleTabs(): Promise<Map<string, string>> {
	const state =
		process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	const file = join(state, "opencode/latest/tui/tabs.json");
	const st = await statAsync(file);
	if (!st) return new Map();
	const hit = soleTabsCache.get(file, st);
	if (hit) return hit;
	const tabs = new Map<string, string>();
	try {
		const rows = JSON.parse(await headAsync(file, 1024 * 1024));
		if (!rows.global?.tabs?.length)
			for (const [cwd, value] of Object.entries(rows.cwd ?? {})) {
				const list = (value as { tabs?: { sessionID?: string }[] } | null)
					?.tabs;
				const id =
					Array.isArray(list) && list.length === 1
						? list[0]?.sessionID
						: undefined;
				if (typeof id === "string" && nativeOpencodeId(id)) tabs.set(cwd, id);
			}
		return soleTabsCache.set(file, st, tabs);
	} catch {
		return tabs;
	}
}

const described = new BoundedMap<string, SessionInfo>(500);

export async function scanOpencode(): Promise<Scanned[]> {
	const table = await processSnapshot();
	if (!opencodeServiceRunning(table)) return [];
	const active = await opencodeGet<Record<string, { type?: string }>>(
		table,
		"/api/session/active",
	);
	if (!active || typeof active !== "object")
		throw new Error("opencode: session list unreadable");
	const out: Scanned[] = [];
	const taken = new Set<string>();
	const busyDirs = new Set<string>();
	const scanned = (
		id: string,
		info: SessionInfo | null,
		status: Scanned["status"],
		meta: Record<string, string> = {},
	): Scanned => ({
		harness: opencode.id,
		sessionId: id,
		pid: null,
		...(meta.tuiPid && { discoveryPid: Number(meta.tuiPid) }),
		cwd: dirOf(info),
		status,
		model: info?.model?.id ?? null,
		meta: {
			...(info?.title
				? {
						title: info.title,
						harnessName: info.title,
						harnessNameSource: "auto",
					}
				: {}),
			...meta,
		},
	});
	for (const [id, state] of Object.entries(active)) {
		const read = await opencodeGet<SessionInfo>(
			table,
			`/api/session/${encodeURIComponent(id)}`,
		);
		if (read?.id === id) described.set(id, read);
		// Without a description this can be a child session, so do not show it.
		const info = described.get(id);
		if (!info || info.parentID) continue;
		taken.add(id);
		const dir = dirOf(info);
		if (dir) busyDirs.add(dir);
		out.push(
			scanned(
				id,
				info,
				["running", "busy", "retry"].includes(state?.type ?? "")
					? "busy"
					: state?.type === "idle"
						? "idle"
						: "unknown",
				{
					sessionFrom: "active",
				},
			),
		);
	}
	const tuis = opencodeTuis(table);
	if (tuis.length === 0) return out;
	const cwds = await processCwds(tuis.map((t) => t.pid));
	const tabs = tuis.some((t) => requestedTab(t.args))
		? await soleTabs()
		: new Map<string, string>();
	const counts = new Map<string, number>();
	for (const cwd of cwds.values())
		if (cwd) counts.set(cwd, (counts.get(cwd) ?? 0) + 1);
	for (const tui of tuis) {
		const cwd = cwds.get(tui.pid);
		if (!cwd) continue;
		const requested = requestedTab(tui.args);
		if (requested && counts.get(cwd) === 1 && tabs.get(cwd) === requested) {
			const existing = out.find(
				(row) => row.sessionId === requested && row.cwd === cwd,
			);
			if (existing) {
				existing.meta.tuiPid = String(tui.pid);
				existing.discoveryPid = tui.pid;
				existing.meta.sessionFrom = "tab";
				continue;
			}
			const info = await opencodeGet<SessionInfo>(
				table,
				`/api/session/${requested}`,
			);
			if (info?.id === requested && !info.parentID && dirOf(info) === cwd) {
				taken.add(requested);
				out.push(
					scanned(requested, info, "idle", {
						tuiPid: String(tui.pid),
						sessionFrom: "tab",
					}),
				);
				continue;
			}
		}
		if (busyDirs.has(cwd)) continue;
		const list = await opencodeGet<SessionInfo[]>(
			table,
			`/api/session?directory=${encodeURIComponent(cwd)}&parentID=null&limit=10&order=desc`,
		);
		const newest = (Array.isArray(list) ? list : [])
			.filter(
				(s) => s.id && !s.parentID && !taken.has(s.id) && dirOf(s) === cwd,
			)
			.sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))[0];
		if (!newest?.id) continue;
		taken.add(newest.id);
		out.push(
			scanned(newest.id, newest, "idle", {
				tuiPid: String(tui.pid),
				sessionFrom: "folder",
			}),
		);
	}
	return out;
}

function opencodeConfigDir(): string {
	return (
		process.env.OPENCODE_CONFIG_DIR ||
		join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
	);
}

function opencodeConfig(): string {
	if (process.env.OPENCODE_CONFIG) return process.env.OPENCODE_CONFIG;
	const dir = opencodeConfigDir();
	const jsonc = join(dir, "opencode.jsonc");
	return exists(jsonc) || !exists(join(dir, "opencode.json"))
		? jsonc
		: join(dir, "opencode.json");
}

function hasOpenCodeTarget(agent: Agent): boolean {
	return (
		agent.harness === "opencode" && !!agent.sessionId && !isFolderGuess(agent)
	);
}

async function stillOwnsTab(
	agent: Agent,
	table: Awaited<ReturnType<typeof processSnapshot>>,
): Promise<boolean> {
	const tuis = opencodeTuis(table);
	const pid = Number(agent.meta.tuiPid);
	const tui = tuis.find((entry) => entry.pid === pid);
	if (!agent.cwd || !tui || requestedTab(tui.args) !== agent.sessionId)
		return false;
	const [cwds, tabs] = await Promise.all([
		processCwds(tuis.map((entry) => entry.pid)),
		soleTabs(),
	]);
	return (
		cwds.get(pid) === agent.cwd &&
		[...cwds.values()].filter((cwd) => cwd === agent.cwd).length === 1 &&
		tabs.get(agent.cwd) === agent.sessionId
	);
}

export const opencode: HarnessDriver = {
	...opencodeIdent,
	readSession: readOpencodeSession,
	searchSessions: searchOpencodeSessions,
	nativeResume: {
		valid: nativeOpencodeId,
		args: (id) => ["opencode", "--session", id],
	},
	transcript: opencodeTranscript,
	async activity(agent) {
		return agent.sessionId && hasOpenCodeTarget(agent)
			? opencodeActivity(agent.sessionId)
			: null;
	},

	scan: {
		intervalMs: 5000,
		// With the service down Pulsar cannot see sessions, which is not proof
		// that they ended: let liveness judge them instead of a mass "gone".
		sessions: async () =>
			opencodeServiceRunning(await processSnapshot())
				? scanOpencode()
				: { sessions: [], partial: true as const },
	},

	serverInteractions: {
		intervalMs: 1500,
		pending: (_, incomplete) => opencodePending(incomplete),
		reply: opencodeReply,
	},

	subagents: {
		list: listOpencodeSubagents,
		archive: (agent, key) =>
			listArchivedOpencodeChildren(agent.sessionId ?? "", key),
		direct: true,
		interruptBySession: true,
	},

	push: {
		canPush: hasOpenCodeTarget,
		canSteer: hasOpenCodeTarget,
		async deliver(agent, text, priority) {
			const via = "opencode-api";
			const fail = (detail: string, uncertain?: boolean) => ({
				ok: false as const,
				via,
				detail,
				...(uncertain && { uncertain }),
			});
			const tab = agent.meta.sessionFrom === "tab";
			const table = tab
				? await freshProcessSnapshot(1500, "user")
				: await processSnapshot(2000, "user");
			if (!table || !opencodeServiceRunning(table))
				return fail("OpenCode service is not running");
			if (tab && !(await stillOwnsTab(agent, table)))
				return fail(
					"OpenCode no longer confirms this session as the local terminal tab.",
				);
			const id = `msg_pulsar_${lazyCrypto().randomUUID()}`;
			const r = await opencodeRequest(
				table,
				"POST",
				`/api/session/${encodeURIComponent(agent.sessionId!)}/prompt`,
				{
					body: {
						id,
						text,
						delivery: deliverNow(priority, agent.status === "idle")
							? "steer"
							: "queue",
						resume: true,
					},
					timeoutMs: 20_000,
					lane: "user",
				},
			);
			if (!r.ok) return fail(r.error, r.uncertain);
			type PromptReceipt = { id?: string; sessionID?: string; type?: string };
			const body = r.body as (PromptReceipt & { data?: PromptReceipt }) | null;
			const receipt = body?.data ?? body;
			return receipt?.id === id &&
				receipt.sessionID === agent.sessionId &&
				receipt.type === "user"
				? { ok: true, via }
				: fail(
						"OpenCode did not confirm the submitted prompt on this session.",
						true,
					);
		},
	},

	canInterrupt: hasOpenCodeTarget,
	async interrupt(agent) {
		const via = "opencode-api";
		const stop = (
			result: "unsupported" | "pending" | "not-running",
			detail: string,
		) => ({ result, via, detail });
		if (!hasOpenCodeTarget(agent))
			return stop("unsupported", "No confirmed OpenCode session");
		const table = await processSnapshot();
		if (!agent.sessionId || !opencodeServiceRunning(table))
			return stop("unsupported", "OpenCode service is not running");
		const r = await opencodeRequest(
			table,
			"POST",
			`/api/session/${encodeURIComponent(agent.sessionId)}/interrupt`,
			{ timeoutMs: 20_000, lane: "user" },
		);
		if (!r.ok)
			return r.status === 404 ||
				(r.status === null && /\bSessionNotFound\b/i.test(r.error))
				? stop("not-running", "no such session")
				: stop(r.uncertain ? "pending" : "unsupported", r.error);
		const body = r.body as {
			interrupted?: boolean;
			data?: { interrupted?: boolean };
		} | null;
		const interrupted = body?.interrupted ?? body?.data?.interrupted;
		if (typeof interrupted !== "boolean")
			return stop(
				"pending",
				"OpenCode did not confirm whether the turn stopped.",
			);
		return { result: interrupted ? "interrupted" : "not-running", via };
	},

	async model(agent) {
		if (!agent.sessionId) return null;
		// The session selection takes effect before the next assistant message.
		const info = await opencodeGet<SessionInfo>(
			await processSnapshot(),
			`/api/session/${encodeURIComponent(agent.sessionId)}`,
		);
		if (info?.id === agent.sessionId && info.model?.id) return info.model.id;
		if (!info) return null;
		for (const m of (await opencodeMessages(agent.sessionId)) as Array<{
			type?: string;
			model?: { id?: string };
		}>) {
			if (m.type === "assistant" && m.model?.id) return m.model.id;
		}
		return null;
	},

	async sessionLog(agent) {
		if (!agent.sessionId) return "";
		return JSON.stringify(
			(await opencodeMessages(agent.sessionId)).slice(0, 50),
		);
	},

	setup: {
		detect: (path) =>
			!!which("opencode", path) ||
			exists(opencodeConfigDir()) ||
			exists(opencodeConfig()),
		configured: () => {
			const cfg = readJsonc(opencodeConfig());
			return !!(
				getPath(cfg, ["mcp", "servers", "pulsar"]) ??
				getPath(cfg, ["mcp", "pulsar"])
			);
		},
		plan: (ctx) => {
			const file = opencodeConfig();
			const cfg = readJsonc(file);
			const mcp = getPath(cfg, ["mcp"]) as Record<string, unknown> | undefined;
			const path =
				!mcp || "servers" in mcp
					? ["mcp", "servers", "pulsar"]
					: ["mcp", "pulsar"];
			return [
				...(ctx.mcp
					? [
							jsonAction(
								"opencode",
								file,
								path,
								{
									type: "local",
									command: [ctx.node, ctx.cli, "mcp"],
									enabled: true,
								},
								"mcp",
							),
						]
					: []),
				...skillFor("opencode", join(opencodeConfigDir(), "skills"), ctx),
			];
		},
	},
};
