import { open, realpath } from "node:fs/promises";
import { exec } from "../exec.ts";
import type { Agent } from "../types.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	antigravityFiles,
} from "./antigravity-ident.ts";

const source = /^I\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ ([\w.]+):\d+\] (.*)$/;
const emptyState = () => ({
	mode: null as string | null,
	model: null as string | null,
	active: null as string | null,
	ownsLog: false,
	invalid: false,
});
type State = ReturnType<typeof emptyState>;
function consume(tail: string, pid: number, state: State) {
	for (const line of tail.split("\n").slice(0, -1)) {
		const match = source.exec(line);
		if (!match) continue;
		const [, file, text] = match;
		if (
			file === "server.go" &&
			text?.startsWith("Starting language server process with pid ")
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
			file === "server.go" &&
			text?.startsWith("Starting conversation update stream for ")
		) {
			const id = text.slice("Starting conversation update stream for ".length);
			if (state.active !== null && state.active !== id) {
				state.mode = null;
				state.model = null;
			}
			state.active = id;
		}
		if (
			file === "model_config_manager.go" &&
			text?.startsWith("Propagating selected model override to backend:")
		) {
			state.model =
				/^Propagating selected model override to backend: label="([\p{L}\p{N} ._:/()+-]{1,160})"$/u.exec(
					text,
				)?.[1] ?? null;
		}
		if (file !== "manager.go") continue;
		if (text === "auto mode is unavailable, falling back to default")
			state.mode = "default";
		else if (text?.startsWith("SetCycleMode called: ")) {
			const value = text.slice("SetCycleMode called: ".length);
			state.mode = ["accept-edits", "auto", "plan", ""].includes(value)
				? value || "default"
				: null;
		}
	}
}

function settings(state: State, session: string) {
	const { ownsLog, active, model, mode } = state;
	if (state.invalid || !ownsLog || active !== session) return null;
	const effort =
		/ \((low|medium|high|xhigh|max)\)$/i
			.exec(model ?? "")?.[1]
			?.toLowerCase() ?? null;
	return { mode, model, effort };
}

export function antigravitySettingsFromLog(
	text: string,
	session: string,
	pid: number,
) {
	const state = emptyState();
	consume(text, pid, state);
	return settings(state, session);
}

type Checkpoint = { inode: number; offset: number; state: State };
const checkpoints = new Map<string, Checkpoint>();

// A long-lived CLI can go days between settings changes. Retain only parsed
// provenance and public settings, and resume at the last complete record.
export async function readAntigravitySettings(
	log: string,
	session: string,
	pid: number,
) {
	const file = await open(log, "r");
	try {
		const { size, ino } = await file.stat();
		const key = `${pid}:${log}`;
		const saved = checkpoints.get(key);
		let offset = 0;
		let state = emptyState();
		if (saved?.inode === ino && saved.offset <= size) {
			offset = saved.offset;
			state = { ...saved.state };
		}
		const limit = 8 * 1024 * 1024;
		let skipPartial = false;
		if (!offset || size - offset > limit) {
			const head = Buffer.alloc(512);
			await file.read(head, 0, head.length, 0);
			if (
				!head
					.toString()
					.split("\n")[0]
					?.endsWith(`] Starting language server process with pid ${pid}`)
			)
				return null;
		}
		if (size - offset > limit) {
			state = { ...emptyState(), ownsLog: true, active: "" };
			offset = size - limit;
			skipPartial = true;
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
				consume(data.toString("utf8", first, last + 1), pid, state);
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
				state,
			});
		}
		return settings(state, session);
	} finally {
		await file.close();
	}
}

/** Native launch flags and settings are preferences; this is the running CLI's own record. */
export async function recordedAntigravitySettings(agent: Agent) {
	const { pid, sessionId } = agent;
	if (
		!pid ||
		!sessionId ||
		!ANTIGRAVITY_SESSION_ID.test(sessionId) ||
		agent.meta.acp === "1" ||
		agent.meta.subagentOf ||
		agent.status === "gone"
	)
		return null;
	const directory = await realpath(antigravityConversations()).catch(
		() => null,
	);
	if (!directory) return null;
	const opts = { lane: "user" as const, timeoutMs: 3000 };
	const fds = await exec(
		"lsof",
		["-n", "-P", "-w", "-Ffn", "-p", String(pid)],
		opts,
	);
	if (!fds.ok) return null;
	const { presence, log } = antigravityFiles(fds.stdout, directory);
	if (presence.length !== 1 || presence[0] !== sessionId || !log) return null;
	// Log names have second precision. Two sessions launched together can share a file.
	const owners = await exec("lsof", ["-n", "-P", "-w", "-t", log], opts);
	if (!owners.ok || owners.stdout.trim() !== String(pid)) return null;
	return readAntigravitySettings(log, sessionId, pid).catch(() => null);
}

export async function recordedAntigravityMode(agent: Agent) {
	return (await recordedAntigravitySettings(agent))?.mode ?? null;
}
