import { open, realpath } from "node:fs/promises";
import { exec } from "../exec.ts";
import { execLsof } from "../processes.ts";
import type { Agent } from "../types.ts";
import { antigravityChildParents } from "./antigravity-children.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	antigravityFiles,
	antigravityLogCandidates,
} from "./antigravity-ident.ts";

const sourceRe = /^I\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ ([\w.]+):\d+\] (.*)$/;
const emptyState = () => ({
	mode: null as string | null,
	processMode: null as string | null,
	model: null as string | null,
	active: null as string | null,
	ownsLog: false,
	invalid: false,
	skipPermissions: false,
	seenConversationManager: false,
});
type State = ReturnType<typeof emptyState>;

function setActive(state: State, id: string) {
	if (state.active !== null && state.active !== id) {
		state.mode = state.processMode;
		state.model = null;
	}
	state.active = id;
}

function consume(
	tail: string,
	pid: number,
	state: State,
	ignoredStreams?: ReadonlySet<string>,
) {
	const streamPrefix = "Starting conversation update stream for ";
	const modelRe =
		/^Propagating selected model override to backend: label="([\p{L}\p{N} ._:/()+-]{1,160})"$/u;
	for (const line of tail.split("\n").slice(0, -1)) {
		const m = sourceRe.exec(line);
		if (!m) continue;
		const [, file, text] = m;
		if (!text) continue;
		if (
			file === "server.go" &&
			text.startsWith("Starting language server process with pid ")
		) {
			if (
				state.ownsLog ||
				text !== `Starting language server process with pid ${pid}`
			) {
				state.invalid = true;
				return;
			}
			state.ownsLog = true;
		}
		if (
			(file === "overrides.go" || file === "session.go") &&
			text.includes("--dangerously-skip-permissions") &&
			text.includes("auto-approving all tool permissions")
		)
			state.skipPermissions = true;
		if (
			file === "conversation_manager.go" &&
			text.startsWith("Streaming conversation ")
		) {
			const id = text.slice("Streaming conversation ".length).trim();
			if (id) {
				state.seenConversationManager = true;
				setActive(state, id);
			}
		}
		if (file === "server.go" && text.startsWith(streamPrefix)) {
			const id = text.slice(streamPrefix.length).trim();
			if (id && !ignoredStreams?.has(id) && !state.seenConversationManager)
				setActive(state, id);
		}
		if (
			file === "model_config_manager.go" &&
			text.startsWith("Propagating selected model override to backend:")
		)
			state.model = modelRe.exec(text)?.[1] ?? null;
		if (file !== "manager.go" && file !== "admin_controls_manager.go") continue;
		if (text === "auto mode is unavailable, falling back to default") {
			state.mode = "default";
			if (file === "admin_controls_manager.go") state.processMode = "default";
		} else if (text.startsWith("SetCycleMode called: ")) {
			const v = text.slice("SetCycleMode called: ".length);
			const parsed = ["accept-edits", "auto", "plan", ""].includes(v)
				? v || "default"
				: null;
			state.mode = parsed;
			if (file === "admin_controls_manager.go") state.processMode = parsed;
		}
	}
}

function settings(state: State, session: string) {
	if (state.invalid || !state.ownsLog || state.active !== session) return null;
	const mode = state.skipPermissions
		? "auto"
		: (state.mode ?? state.processMode);
	const effort =
		/ \((low|medium|high|xhigh|max)\)$/i
			.exec(state.model ?? "")?.[1]
			?.toLowerCase() ?? null;
	return { mode, model: state.model, effort };
}

export function antigravitySettingsFromLog(
	text: string,
	session: string,
	pid: number,
	opts?: { childIds?: ReadonlySet<string> },
) {
	const state = emptyState();
	consume(text, pid, state, opts?.childIds);
	return settings(state, session);
}

type Checkpoint = {
	inode: number;
	offset: number;
	childCount: number;
	state: State;
};
const checkpoints = new Map<string, Checkpoint>();
const RESOLVED_LOG_TTL_MS = 5_000;
const resolvedLogCache = new Map<string, { log: string; at: number }>();

function hasPidHeader(headText: string, pid: number): boolean {
	for (const line of headText.split("\n")) {
		const m = sourceRe.exec(line);
		if (
			m?.[1] === "server.go" &&
			m[2] === `Starting language server process with pid ${pid}`
		)
			return true;
	}
	return false;
}

// Retain only parsed provenance and public settings, resuming at the last complete record.
export async function readAntigravitySettings(
	log: string,
	session: string,
	pid: number,
	opts?: { childIds?: ReadonlySet<string> },
) {
	const file = await open(log, "r");
	try {
		const { size, ino } = await file.stat();
		const key = `${pid}:${log}`;
		const childCount = opts?.childIds?.size ?? 0;
		const saved = checkpoints.get(key);
		let offset = 0;
		let state = emptyState();
		if (
			saved?.inode === ino &&
			saved.offset <= size &&
			saved.childCount === childCount
		) {
			offset = saved.offset;
			state = { ...saved.state };
		}
		const limit = 8 * 1024 * 1024;
		let skipPartial = false;
		if (!offset || size - offset > limit) {
			const preLen = Math.min(size, 64 * 1024);
			const pre = Buffer.alloc(preLen);
			const { bytesRead } = await file.read(pre, 0, preLen, 0);
			const preText = pre.subarray(0, bytesRead).toString("utf8");
			if (!hasPidHeader(preText.slice(0, 4096), pid)) return null;
			if (size - offset > limit) {
				state = emptyState();
				const lastNl = preText.lastIndexOf("\n");
				if (lastNl >= 0)
					consume(preText.slice(0, lastNl + 1), pid, state, opts?.childIds);
				if (state.invalid || !state.ownsLog) return null;
				offset = size - limit;
				skipPartial = true;
			}
		}
		let carry = Buffer.alloc(0);
		const chunk = Buffer.alloc(Math.min(256 * 1024, size - offset));
		while (offset < size) {
			const { bytesRead } = await file.read(
				chunk,
				0,
				Math.min(chunk.length, size - offset),
				offset,
			);
			if (!bytesRead) return null;
			offset += bytesRead;
			const data = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
			const last = data.lastIndexOf(10);
			const first = skipPartial ? data.indexOf(10) + 1 : 0;
			if (last >= 0) {
				consume(
					data.toString("utf8", first, last + 1),
					pid,
					state,
					opts?.childIds,
				);
				skipPartial = false;
			}
			carry = data.subarray(last + 1);
			if (carry.length > 4096) {
				carry = Buffer.alloc(0);
				skipPartial = true;
			}
		}
		if (!skipPartial) {
			if (checkpoints.size > 64) checkpoints.clear();
			checkpoints.set(key, {
				inode: ino,
				offset: offset - carry.length,
				childCount,
				state,
			});
		}
		return settings(state, session);
	} finally {
		await file.close();
	}
}

function resolveRootTarget(agent: Agent, allowSubagent: boolean) {
	const { pid, sessionId } = agent;
	if (!pid || !sessionId || agent.meta.acp === "1" || agent.status === "gone")
		return null;
	if (agent.meta.subagentOf) {
		if (!allowSubagent) return null;
		const rootId =
			agent.meta.nativeRootSessionId ??
			agent.meta.subagentOf.replace(/^antigravity:/, "");
		return ANTIGRAVITY_SESSION_ID.test(rootId)
			? { pid, sessionId: rootId }
			: null;
	}
	return ANTIGRAVITY_SESSION_ID.test(sessionId) ? { pid, sessionId } : null;
}

/** Native launch flags and settings are preferences; this is the running CLI's own record. */
export async function recordedAntigravitySettings(
	agent: Agent,
	opts: { allowSubagent?: boolean } = {},
) {
	const target = resolveRootTarget(agent, Boolean(opts.allowSubagent));
	if (!target) return null;
	const dir = await realpath(antigravityConversations()).catch(() => null);
	if (!dir) return null;
	let childIds: ReadonlySet<string> = new Set();
	try {
		childIds = new Set(antigravityChildParents(dir, target.sessionId).keys());
	} catch {}
	const key = `${target.pid}:${target.sessionId}`;
	const cached = resolvedLogCache.get(key);
	if (cached && Date.now() - cached.at < RESOLVED_LOG_TTL_MS) {
		const hit = await readAntigravitySettings(
			cached.log,
			target.sessionId,
			target.pid,
			{ childIds },
		).catch(() => null);
		if (hit) return hit;
		resolvedLogCache.delete(key);
	}
	const lsofOpts = { lane: "user" as const, timeoutMs: 3000 };
	const fds = await execLsof(
		["-n", "-P", "-w", "-Ffn", "-p", String(target.pid)],
		lsofOpts,
	);
	if (!fds.ok) return null;
	const { presence } = antigravityFiles(fds.stdout, dir);
	if (presence.length !== 1 || presence[0] !== target.sessionId) return null;
	// Prefer stdio logs first when multiple logs share FDs.
	for (const candidate of antigravityLogCandidates(fds.stdout, dir)) {
		const owners = await execLsof(
			["-n", "-P", "-w", "-t", candidate],
			lsofOpts,
		);
		if (!owners.ok || owners.stdout.trim() !== String(target.pid)) continue;
		const parsed = await readAntigravitySettings(
			candidate,
			target.sessionId,
			target.pid,
			{ childIds },
		).catch(() => null);
		if (!parsed) continue;
		if (resolvedLogCache.size >= 64) {
			const oldest = resolvedLogCache.keys().next().value;
			if (oldest !== undefined) resolvedLogCache.delete(oldest);
		}
		resolvedLogCache.set(key, { log: candidate, at: Date.now() });
		return parsed;
	}
	return null;
}

export async function recordedAntigravityMode(agent: Agent) {
	const mode =
		(await recordedAntigravitySettings(agent, { allowSubagent: true }))?.mode ??
		null;
	if (mode) return mode;
	if (
		process.platform !== "win32" &&
		agent.pid &&
		agent.meta.acp !== "1" &&
		agent.status !== "gone"
	) {
		const res = await exec(
			"ps",
			["-ww", "-o", "args=", "-p", String(agent.pid)],
			{
				lane: "user",
				timeoutMs: 2000,
			},
		);
		if (
			res.ok &&
			/(?:^|\s)--dangerously-skip-permissions(?=\s|$)/.test(res.stdout)
		)
			return "auto";
	}
	return null;
}
