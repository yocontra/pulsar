import { readdir, readFile, watch } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { debugLog } from "../log.ts";
import { pidAlive } from "../processes.ts";
import {
	type Action,
	addHook,
	cliUndo,
	hookIsCurrent,
	mcpCommand,
	removeHook,
	type SetupContext,
	skillFor,
	type Undo,
} from "../setup/actions.ts";
import {
	editJson,
	exists,
	getPath,
	readJsonc,
	runCli,
	tryCli,
	which,
} from "../setup/files.ts";
import { isPane, panePid as panePidOf, sendKeys } from "../tmux.ts";
import { claudeTurnFailed } from "../transcripts/turn-outcome.ts";
import type { Agent, AgentStatus } from "../types.ts";
import {
	BoundedMap,
	claudeProjectSlug,
	headAsync,
	lastModel,
	statAsync,
	tailAsync,
} from "../util.ts";
import { claudeLocalAnswer } from "./claude-approvals.ts";
import {
	type ClaudeSessionRecord,
	claudeIdent,
	claudeNameMeta,
	claudeSessionsDir,
	configDir,
	readClaudeSession as readClaudeSessionAsync,
} from "./claude-ident.ts";
import { classifyClaude, decideClaude } from "./claude-interactions.ts";
import {
	claudeSessionDir,
	claudeSubagentStamp,
	claudeSubagentTranscript,
	listClaudeSubagents,
	TEAMMATE_QUIET_MS,
} from "./claude-subagents.ts";
import { parseClaude } from "./claude-transcript.ts";
import { StatCache, TtlMissCache } from "./shared.ts";
import type {
	DeliveryResult,
	HarnessDriver,
	InterruptOutcome,
	Scanned,
} from "./types.ts";

/** The tmux pane id (`%9`) in a session record's `tmux` field. */
function tmuxPane(rec: ClaudeSessionRecord | null): string | null {
	const m = /(%\d+)$/.exec(rec?.tmux ?? "");
	return m && isPane(m[1]) ? m[1] : null;
}

/** An Escape key can stop only the exact conversation running as the pane's
 * root process. A parent shell can change its foreground job between checks. */
async function ownedClaudePane(pid: number, session: string) {
	const rec = await readClaudeSessionAsync(pid);
	const pane = tmuxPane(rec);
	if (!pane || rec?.pid !== pid || rec.sessionId !== session) return null;
	return (await panePidOf(pane)) === pid ? pane : null;
}

const stopPanes = new BoundedMap<
	number,
	{ session: string; at: number; owned: boolean }
>(1000);
function canInterruptClaude(agent: Agent) {
	const { pid, sessionId } = agent;
	if (agent.harness !== "claude" || !pid || !sessionId || agent.meta.subagentOf)
		return false;
	const hit = stopPanes.get(pid);
	if (hit?.session === sessionId && Date.now() - hit.at < 5000)
		return hit.owned;
	// Refresh a known pane without briefly hiding the control. Dispatch verifies
	// both the session file and tmux again before it sends a key.
	const entry = {
		session: sessionId,
		at: Date.now(),
		owned: hit?.session === sessionId && hit.owned,
	};
	stopPanes.set(pid, entry);
	void ownedClaudePane(pid, sessionId).then(
		(pane) => {
			entry.owned = pane !== null;
		},
		() => {
			entry.owned = false;
		},
	);
	return entry.owned;
}

/** Observe Claude's own acknowledgement. Watch the directory because the CLI
 * can replace the record instead of updating it in place. */
async function claudeReturnedIdle(pid: number, sessionId: string) {
	const idle = async () => {
		const rec = await readClaudeSessionAsync(pid);
		return (
			rec?.pid === pid && rec.sessionId === sessionId && rec.status === "idle"
		);
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 1800);
	try {
		const updates = watch(claudeSessionsDir(), { signal: controller.signal });
		if (await idle()) return true;
		for await (const event of updates) {
			if (
				(!event.filename || event.filename.endsWith(`${pid}.json`)) &&
				(await idle())
			)
				return true;
		}
	} catch {
		// Some filesystems coalesce notifications; check the final record below.
	} finally {
		controller.abort();
		clearTimeout(timer);
	}
	return idle();
}

async function interruptClaude(agent: Agent): Promise<InterruptOutcome> {
	const via = "tmux-escape";
	const fail = (detail: string): InterruptOutcome => ({
		result: "unsupported",
		via,
		detail,
	});
	const { pid, sessionId } = agent;
	if (agent.harness !== "claude" || !pid || !sessionId || agent.meta.subagentOf)
		return fail("No native Claude session owns this terminal.");
	const pane = await ownedClaudePane(pid, sessionId);
	if (!pane)
		return fail("The Claude session does not own a dedicated tmux pane.");
	const current = await readClaudeSessionAsync(pid);
	if (
		current?.pid !== pid ||
		current.sessionId !== sessionId ||
		tmuxPane(current) !== pane
	)
		return fail("The native terminal's session changed.");
	if (current.status !== "busy") return { result: "not-running", via };
	const sent = await sendKeys(pane, { keys: ["Escape"] }, { rootPid: pid });
	if (!sent.ok) return fail(sent.error ?? "sendKeys failed");
	if (!(await claudeReturnedIdle(pid, sessionId)))
		return {
			result: "pending",
			via,
			detail:
				"Escape was sent, but Claude did not confirm that the turn stopped.",
		};
	return { result: "interrupted", via };
}

/**
 * A Claude Code session id as Claude writes it (a UUID): letters, digits
 * and dashes only. A registering client chooses the id, so anything else
 * (`../`, a slash) never reaches a file path.
 */
export function isClaudeSessionId(id: string): boolean {
	return /^[A-Za-z0-9-]{1,128}$/.test(id);
}

/** Claude Code transcript: ~/.claude/projects/<cwd with non-alphanumerics as ->/<session>.jsonl. */
function claudeTranscriptPath(
	cwd: string | null,
	sessionId: string,
): string | null {
	if (!cwd || !isClaudeSessionId(sessionId)) return null;
	return join(
		configDir(),
		"projects",
		claudeProjectSlug(cwd),
		`${sessionId}.jsonl`,
	);
}

const movedTranscripts = new BoundedMap<string, string>(1000);
const movedMisses = new TtlMissCache<string, true>(5000, 1000);

/** Finds a Claude transcript even if the session moved cwd after startup. */
export async function claudeTranscript(
	cwd: string | null,
	sessionId: string,
): Promise<string | null> {
	const file = claudeTranscriptPath(cwd, sessionId);
	if (file && (await statAsync(file))) return file;
	if (!isClaudeSessionId(sessionId)) return null;
	const root = join(configDir(), "projects");
	const key = `${root}\0${sessionId}`;
	const moved = movedTranscripts.get(key);
	if (moved && (await statAsync(moved))) return moved;
	if (movedMisses.get(key)) return null;
	let folders: string[] = [];
	try {
		folders = await readdir(root);
	} catch {}
	for (const folder of folders) {
		const path = join(root, folder, `${sessionId}.jsonl`);
		if (path !== file && (await statAsync(path))) {
			movedTranscripts.set(key, path);
			movedMisses.delete(key);
			return path;
		}
	}
	movedMisses.set(key, true);
	return null;
}

const modelCache = new StatCache<string | null>(1000);

async function claudeModel(
	cwd: string | null,
	sessionId: string,
): Promise<string | null> {
	const file = claudeTranscriptPath(cwd, sessionId);
	const st = file ? await statAsync(file) : null;
	return file && st
		? modelCache.getOrLoad(file, st, async () =>
				lastModel(await tailAsync(file)),
			)
		: null;
}

function claudeStatus(
	status: string | undefined,
	waitingFor?: string,
	delegated = false,
): AgentStatus {
	if (!status) return "unknown";
	if (status === "waiting")
		return waitingFor === "dialog open" && !delegated ? "idle" : "busy";
	return status === "idle" ? "idle" : "busy";
}

async function delegatedActive(
	cwd: string | null,
	sessionId: string,
): Promise<boolean> {
	const dir = claudeSessionDir(cwd, sessionId);
	if (!dir) return false;
	const folder = join(dir, "subagents");
	let files: string[];
	try {
		files = (await readdir(folder)).filter((f) => f.endsWith(".jsonl"));
	} catch {
		return false;
	}
	const since = Date.now() - TEAMMATE_QUIET_MS;
	return (await Promise.all(files.map((f) => statAsync(join(folder, f))))).some(
		(st) => !!st && st.mtimeMs >= since,
	);
}

/** Every live Claude Code session with an inbox socket (no blocking reads: it runs in the daemon). */
async function scanClaude(): Promise<Scanned[]> {
	let files: string[] = [];
	try {
		files = (await readdir(claudeSessionsDir())).filter((f) =>
			/^\d+\.json$/.test(f),
		);
	} catch {
		return [];
	}
	const found = await Promise.all(
		files.map(async (file): Promise<Scanned | null> => {
			try {
				const rec = await readClaudeSessionAsync(Number(file.slice(0, -5)));
				if (!rec?.pid || !rec.sessionId || !pidAlive(rec.pid)) return null;
				return {
					harness: claude.id,
					sessionId: rec.sessionId,
					pid: rec.pid,
					cwd: rec.cwd ?? null,
					status: claudeStatus(
						rec.status,
						rec.waitingFor,
						rec.status === "waiting" &&
							rec.waitingFor === "dialog open" &&
							(await delegatedActive(rec.cwd ?? null, rec.sessionId)),
					),
					model: await claudeModel(rec.cwd ?? null, rec.sessionId),
					waitingFor:
						rec.status === "waiting" ? rec.waitingFor || "a dialog" : null,
					meta: {
						...(rec.messagingSocketPath
							? { socket: rec.messagingSocketPath }
							: {}),
						...claudeNameMeta(rec),
					},
				};
			} catch (e) {
				debugLog(`claude scan skipped ${file}: ${(e as Error).message}`);
				return null;
			}
		}),
	);
	return found.filter((s): s is Scanned => s !== null);
}

const peerTokenCache = new BoundedMap<string, string | null>(1000);

/** Reads the inbox token a Claude session publishes for peers. */
async function claudePeerToken(
	pid: number,
	socketFile: string,
): Promise<string | null> {
	const key = `${pid}:${socketFile}`;
	if (peerTokenCache.has(key)) return peerTokenCache.get(key)!;
	try {
		const dir = claudeSessionsDir();
		const file = (await readdir(dir)).find(
			(f) => f.startsWith(`${pid}.`) && f.endsWith(".key"),
		);
		const token = file
			? (await readFile(join(dir, file), "utf8")).trim()
			: null;
		peerTokenCache.set(key, token);
		return token;
	} catch {
		return null;
	}
}

/**
 * Claude's cross-session envelope, so the receiver shows who sent it. Only the
 * sender's name is stated. pulsar never states a permission mode (`from-mode`):
 * that is the receiver's safety check, and setup asks the user to allow pulsar
 * through it with Claude's own `crossSessionInbound` setting instead.
 */
export function claudeEnvelope(fromName: string, body: string): string {
	const name = `${fromName} via Pulsar`.replace(/["<>\n\r]/g, "").slice(0, 120);
	const safe = body.replace(
		/<\/?cross-session-message/gi,
		"<cross_session_message",
	);
	return `<cross-session-message from-name="${name}">\n${safe}\n</cross-session-message>`;
}

const claudeJson = () =>
	join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
const claudeSettings = () => join(configDir(), "settings.json");

/** What marks pulsar's PermissionRequest hook in Claude's settings. */
const APPROVAL_HOOK_MARKER = " hook claude-permission";
/**
 * Claude's own hook timeout: a day. The command passes it on (`--timeout`),
 * so the daemon keeps a prompt answerable in the app until a minute before
 * Claude gives up on the hook (approvalDeadlineMs). Claude shows its own
 * prompt while the hook runs, so a long wait never holds the terminal up.
 */
export const APPROVAL_HOOK_TIMEOUT_S = 86_400;

const shellQuote = (s: string) =>
	/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;

const CHILD_HOOK_MARKER = " hook claude-subagent";

function claudeHookAction(
	event: string,
	marker: string,
	describe: string,
	group: Record<string, unknown>,
): Action {
	const file = claudeSettings();
	return {
		client: "claude",
		kind: "hook",
		describe,
		apply: () => addHook(file, event, marker, group),
		check: () => hookIsCurrent(file, event, marker, group),
		undo: { type: "hook", file, event, marker },
	};
}

function claudeHookActions(ctx: SetupContext): Action[] {
	const base = `exec ${shellQuote(ctx.node)} ${shellQuote(ctx.cli)}`;
	const childCmd = `${base}${CHILD_HOOK_MARKER}`;
	const turnMarker = " hook claude-turn";
	const turnGroup = {
		hooks: [{ type: "command", command: `${base}${turnMarker}`, timeout: 10 }],
	};
	return [
		...(
			["SubagentStart", "PreToolUse", "PostToolUse", "SubagentStop"] as const
		).map((event) => {
			const pre = event === "PreToolUse";
			return claudeHookAction(
				event,
				CHILD_HOOK_MARKER,
				`add a ${event} hook for the Claude subagent inbox`,
				{
					...(pre && { matcher: "^mcp__pulsar__" }),
					hooks: [
						{
							type: "command",
							command: childCmd,
							timeout: 10,
							...(pre && { onFailure: "block" }),
						},
					],
				},
			);
		}),
		...(
			[
				"UserPromptSubmit",
				"PreToolUse",
				"PostToolUse",
				"Stop",
				"StopFailure",
			] as const
		).map((event) =>
			claudeHookAction(
				event,
				turnMarker,
				`add a ${event} hook for turn-scoped Stop`,
				turnGroup,
			),
		),
	];
}

function approvalHookGroup(ctx: Pick<SetupContext, "node" | "cli">) {
	return {
		matcher: "*",
		hooks: [
			{
				type: "command",
				command: `${shellQuote(ctx.node)} ${shellQuote(ctx.cli)}${APPROVAL_HOOK_MARKER} --timeout ${APPROVAL_HOOK_TIMEOUT_S}`,
				timeout: APPROVAL_HOOK_TIMEOUT_S,
			},
		],
	};
}

export const approvalHookUndo = (): Undo => ({
	type: "hook",
	file: claudeSettings(),
	event: "PermissionRequest",
	marker: APPROVAL_HOOK_MARKER,
});

export function installApprovalHook(
	ctx: Pick<SetupContext, "node" | "cli">,
): Undo {
	addHook(
		claudeSettings(),
		"PermissionRequest",
		APPROVAL_HOOK_MARKER,
		approvalHookGroup(ctx),
	);
	return approvalHookUndo();
}

export function approvalHookIsCurrent(
	ctx: Pick<SetupContext, "node" | "cli">,
): boolean {
	try {
		return hookIsCurrent(
			claudeSettings(),
			"PermissionRequest",
			APPROVAL_HOOK_MARKER,
			approvalHookGroup(ctx),
		);
	} catch {
		return false;
	}
}

/** Removes pulsar's PermissionRequest hook; true when there was one. */
export function removeApprovalHook(): boolean {
	if (!installedApprovalHook()) return false;
	removeHook(claudeSettings(), "PermissionRequest", APPROVAL_HOOK_MARKER);
	return true;
}

function findApprovalHook(): { command: string; timeout?: unknown } | null {
	const list = getPath(readJsonc(claudeSettings()), [
		"hooks",
		"PermissionRequest",
	]);
	if (!Array.isArray(list)) return null;
	for (const g of list as {
		hooks?: { command?: unknown; timeout?: unknown }[];
	}[])
		for (const h of g?.hooks ?? [])
			if (
				typeof h?.command === "string" &&
				h.command.includes(APPROVAL_HOOK_MARKER)
			)
				return { command: h.command, timeout: h.timeout };
	return null;
}

/** The installed hook's timeout in seconds (Claude's default 60 when unset), or null. */
export function installedApprovalHookTimeout(): number | null {
	const hook = findApprovalHook();
	if (!hook) return null;
	return typeof hook.timeout === "number" ? hook.timeout : 60;
}

/** pulsar's PermissionRequest hook command in ~/.claude/settings.json, if installed. */
export function installedApprovalHook(): string | null {
	return findApprovalHook()?.command ?? null;
}

export const claude: HarnessDriver = {
	...claudeIdent,

	nativeResume: {
		valid: (id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id),
		args: (id) => ["claude", "--resume", id],
	},
	async readSession(id) {
		if (!claude.nativeResume!.valid(id)) return null;
		const file = await claudeTranscript(null, id);
		if (!file) return null;
		const stamp = await statAsync(file);
		if (!stamp) return null;
		for (const line of (await headAsync(file, 1024 * 1024)).split("\n")) {
			try {
				const row = JSON.parse(line);
				if (
					row.sessionId === id &&
					!row.isSidechain &&
					typeof row.cwd === "string" &&
					isAbsolute(row.cwd)
				)
					return { cwd: row.cwd, lastSeen: stamp.mtimeMs, sessionFile: file };
			} catch {}
		}
		return null;
	},

	scan: { intervalMs: 4000, sessions: scanClaude, tracksPid: true },

	async tmuxPane(agent) {
		if (agent.harness !== claude.id || agent.pid === null) return null;
		return tmuxPane(await readClaudeSessionAsync(agent.pid));
	},

	canInterrupt: canInterruptClaude,
	interrupt: interruptClaude,

	push: {
		canPush(agent) {
			return agent.harness === claude.id && agent.pid !== null;
		},
		canSteer(agent) {
			return agent.pid !== null;
		},
		async deliver(agent, text, priority, fromName) {
			const { pid, sessionId } = agent;
			const via = "claude-socket";
			const changed = {
				ok: false,
				via,
				detail: "Claude no longer reports this exact conversation and inbox.",
			};
			if (!pid || !sessionId) return changed;
			const record = await readClaudeSessionAsync(pid);
			const socketFile =
				record?.pid === pid && record.sessionId === sessionId
					? record.messagingSocketPath
					: undefined;
			if (!socketFile) return changed;
			const tokenKey = `${pid}:${socketFile}`;
			const token = await claudePeerToken(pid, socketFile);
			// `next` lands between tool calls; `later` waits for the turn to end and wakes an idle session.
			const claudePriority = priority === "urgent" ? "next" : "later";
			const lines = [
				...(token ? [JSON.stringify({ type: "auth", token })] : []),
				JSON.stringify({
					type: "user",
					message: { role: "user", content: claudeEnvelope(fromName, text) },
					priority: claudePriority,
				}),
			];
			return new Promise<DeliveryResult>((resolve) => {
				const socket = connect(socketFile);
				let settled = false;
				let submitted = false;
				const done = (r: DeliveryResult) => {
					if (settled) return;
					settled = true;
					resolve(r);
				};
				const failed = (detail: string) => {
					peerTokenCache.delete(tokenKey);
					done({ ok: false, via, detail, uncertain: submitted });
				};
				socket.setTimeout(5000, () => {
					socket.destroy();
					failed("timed out");
				});
				socket.on("error", (e) => failed(e.message));
				socket.on("data", (chunk) => {
					if (/auth|unauthor|invalid|error/i.test(String(chunk)))
						peerTokenCache.delete(tokenKey);
				});
				socket.on("connect", () => {
					if (settled) return;
					submitted = true;
					socket.write(`${lines.join("\n")}\n`, (error) => {
						if (error) return failed(error.message);
						socket.setTimeout(0);
						// Yield one poll turn so in-process/local readers receive the frame.
						setTimeout(() => done({ ok: true, via }), 5);
						// Give the receiver time to read before closing on macOS.
						setTimeout(() => {
							if (!socket.destroyed) socket.end();
						}, 150).unref();
					});
				});
			});
		},
	},

	// The main log marks subagent records as sidechains (folded under the
	// Task call); each subagent's own log is `subagents.transcript`.
	transcript: {
		async locate(agent) {
			const file = agent.sessionId
				? await claudeTranscript(agent.cwd, agent.sessionId)
				: null;
			return file ? { kind: "file", path: file } : null;
		},
		needsSession: true,
		parse: parseClaude,
		turnFailed: claudeTurnFailed,
	},

	subagents: {
		stamp: claudeSubagentStamp,
		list: (agent) => listClaudeSubagents(agent),
		transcript: claudeSubagentTranscript,
	},

	approvals: {
		watch: (agent, prompt) =>
			claudeLocalAnswer(claudeSessionsDir(), agent, prompt),
	},

	interactions: { classify: classifyClaude, decide: decideClaude },

	async sessionLog(agent) {
		if (!agent.sessionId) return "";
		const file = claudeTranscriptPath(agent.cwd, agent.sessionId);
		return file ? tailAsync(file, 512 * 1024) : "";
	},

	setup: {
		detect: (path) => !!which("claude", path) || exists(configDir()),
		configured: () =>
			!!getPath(readJsonc(claudeJson()), ["mcpServers", "pulsar"]),
		plan: (ctx) => [
			...(ctx.mcp
				? [
						{
							client: "claude",
							kind: "mcp",
							describe: "claude mcp add-json pulsar --scope user",
							apply: () => {
								tryCli("claude", [
									"mcp",
									"remove",
									"pulsar",
									"--scope",
									"user",
								]);
								runCli("claude", [
									"mcp",
									"add-json",
									"pulsar",
									JSON.stringify({ type: "stdio", ...mcpCommand(ctx) }),
									"--scope",
									"user",
								]);
							},
							// `claude mcp add-json --scope user` writes ~/.claude.json's mcpServers.
							check: () => {
								const entry = getPath(readJsonc(claudeJson(), true), [
									"mcpServers",
									"pulsar",
								]) as Record<string, unknown> | undefined;
								const want = { type: "stdio", ...mcpCommand(ctx) };
								return (
									entry?.type === want.type &&
									entry.command === want.command &&
									isDeepStrictEqual(entry.args, want.args)
								);
							},
							undo: cliUndo("claude", [
								"mcp",
								"remove",
								"pulsar",
								"--scope",
								"user",
							]),
						} satisfies Action,
					]
				: []),
			{
				client: "claude",
				kind: "setting",
				describe: `set crossSessionInbound: "accept" in ${claudeSettings()} (allow Pulsar messages in sessions that skip permission prompts)`,
				apply: () =>
					editJson(claudeSettings(), ["crossSessionInbound"], "accept"),
				check: () =>
					getPath(readJsonc(claudeSettings(), true), [
						"crossSessionInbound",
					]) === "accept",
				undo: {
					type: "json",
					file: claudeSettings(),
					path: ["crossSessionInbound"],
				},
			} satisfies Action,
			...claudeHookActions(ctx),
			...skillFor("claude", join(configDir(), "skills"), ctx),
		],
	},
};
