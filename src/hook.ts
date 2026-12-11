import { connect, type Socket } from "node:net";
import { checkedSocketPath } from "./paths.ts";
import { type Frame, readFrames, writeFrame } from "./rpc.ts";
import { PROTOCOL_VERSION, type Registration } from "./types.ts";

const DEFAULT_HOOK_TIMEOUT_S = 3600;
const GIVE_UP_MARGIN_MS = 20_000;
const STDIN_MS = 5_000;
export const SESSION_HOOK_TIMEOUT_MS = 3_500;
const MAX_INPUT = 1024 * 1024;
export const APPROVAL_RETRY_MS = [250, 500, 1000, 2000];
const PARENT_CHECK_MS = 10_000;

export function giveUpMs(hookTimeoutS: number | null): number {
	const ms = (hookTimeoutS ?? DEFAULT_HOOK_TIMEOUT_S) * 1000;
	// Node timers hold at most 2^31-1 ms (~24.8 days).
	return Math.min(2 ** 31 - 1, Math.max(1000, ms - GIVE_UP_MARGIN_MS));
}

interface HookInput {
	session_id?: unknown;
	agent_id?: unknown;
	prompt_id?: unknown;
	hook_event_name?: unknown;
	tool_name?: unknown;
	tool_use_id?: unknown;
	tool_input?: unknown;
	permission_suggestions?: unknown;
	cwd?: unknown;
	transcript_path?: unknown;
}

function readStdin(timeoutMs = STDIN_MS): Promise<string> {
	return new Promise((resolve) => {
		let text = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(text);
		};
		const timer = setTimeout(
			finish,
			Math.max(1, Math.min(STDIN_MS, timeoutMs)),
		);
		timer.unref();
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (c: string) => {
			text += c;
			if (text.length > MAX_INPUT) {
				text = "";
				finish();
			}
		});
		process.stdin.on("end", finish);
		process.stdin.on("error", finish);
	});
}

function open(path: string, timeoutMs?: number): Promise<Socket | null> {
	return new Promise((resolve) => {
		let settled = false;
		const s = connect(path);
		const timer = timeoutMs
			? setTimeout(
					() => {
						if (settled) return;
						settled = true;
						s.destroy();
						resolve(null);
					},
					Math.max(1, timeoutMs),
				)
			: undefined;
		timer?.unref();
		s.once("connect", () => {
			if (timer) clearTimeout(timer);
			if (settled) return;
			settled = true;
			resolve(s);
		});
		s.once("error", () => {
			if (timer) clearTimeout(timer);
			if (settled) return;
			settled = true;
			resolve(null);
		});
	});
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/**
 * `--timeout <s>`: Claude's timeout for this hook, as `pulsar setup` wrote it
 * into the hook command. Claude doesn't pass it in the hook input, and a
 * running session keeps the hook it started with, so the command line is the
 * only true source (today's settings may say otherwise). Null when absent.
 */
export function hookTimeoutArg(args: readonly string[]): number | null {
	const i = args.indexOf("--timeout");
	const n = i >= 0 ? Number(args[i + 1]) : Number.NaN;
	return Number.isInteger(n) && n > 0 ? n : null;
}

/** How one attempt ended: the daemon's answer (maybe none), or the daemon went away. */
export type ApprovalAttempt =
	| { kind: "answer"; decision: unknown }
	| { kind: "lost"; connected: boolean };

function hookSocketClient(
	socket: NonNullable<Awaited<ReturnType<typeof open>>>,
) {
	socket.on("error", () => {});
	let seq = 0;
	const pending = new Map<number, (f: Frame | null) => void>();
	readFrames(socket, (f) => {
		if ("id" in f && !("method" in f)) {
			pending.get(f.id)?.(f);
			pending.delete(f.id);
		}
	});
	socket.on("close", () => {
		for (const p of pending.values()) p(null);
		pending.clear();
	});
	return (method: string, params: unknown) =>
		new Promise<Frame | null>((resolve) => {
			if (socket.destroyed) return resolve(null);
			const id = ++seq;
			pending.set(id, resolve);
			writeFrame(socket, { id, method, params });
		});
}

function claudeRegistration(
	sessionId: string,
	pid: number,
	cwd: string | null,
): Registration {
	return {
		role: "cli",
		harness: "claude",
		sessionId,
		pid,
		cwd,
		project: null,
		branch: null,
		tags: [],
	};
}

/**
 * One connection: `hello`, then `approval.request`. "lost" when the daemon
 * can't be reached, closes the connection before it answers (a restart, a
 * crash), or says it is stopping (`retry`): the prompt should be asked again.
 */
export async function approvalAttempt(
	sock: string,
	registration: Registration,
	params: Record<string, unknown>,
	retrying: boolean,
): Promise<ApprovalAttempt> {
	const socket = await open(sock);
	if (!socket) return { kind: "lost", connected: false };
	const lost = { kind: "lost", connected: true } as const;
	const call = hookSocketClient(socket);
	try {
		const hello = await call("hello", {
			protocol: PROTOCOL_VERSION,
			version: "hook",
			registration,
		});
		if (!hello) return lost;
		// Refused (another protocol, not allowed): no decision. On a retry, a
		// daemon still stopping may refuse: wait for the next one.
		if (!("result" in hello))
			return retrying ? lost : { kind: "answer", decision: null };
		const r = await call("approval.request", params);
		if (!r) return lost;
		if (!("result" in r)) return { kind: "answer", decision: null };
		const result = r.result as { decision?: unknown; retry?: unknown } | null;
		if (result?.retry === true) return lost;
		return { kind: "answer", decision: result?.decision ?? null };
	} finally {
		socket.destroy();
	}
}

/** Returns what to print on stdout ("" for no decision). */
export async function claudePermission(
	raw: string,
	sockPath?: string,
	hookTimeoutS: number | null = null,
	now: () => number = Date.now,
): Promise<string> {
	const started = now();
	let input: HookInput;
	try {
		input = JSON.parse(raw) as HookInput;
	} catch {
		return "";
	}
	const sessionId = str(input.session_id);
	const tool = str(input.tool_name);
	const toolInput = input.tool_input;
	if (
		!sessionId ||
		!tool ||
		(input.hook_event_name !== undefined &&
			input.hook_event_name !== "PermissionRequest") ||
		!toolInput ||
		typeof toolInput !== "object"
	)
		return "";
	let sock: string;
	try {
		sock = sockPath ?? (await checkedSocketPath());
	} catch {
		return "";
	}
	const cwd = str(input.cwd);
	const registration = claudeRegistration(sessionId, process.ppid, cwd);
	const request = {
		sessionId,
		promptId: str(input.prompt_id),
		tool,
		input: toolInput,
		suggestions: Array.isArray(input.permission_suggestions)
			? input.permission_suggestions
			: [],
		cwd,
		transcriptPath: str(input.transcript_path),
		// The daemon waits for the app as long as Claude waits for this hook.
		...(hookTimeoutS ? { hookTimeoutS } : {}),
	};
	const deadline = started + giveUpMs(hookTimeoutS);
	let connected = false;
	for (let tries = 0; ; tries++) {
		const elapsedMs = now() - started;
		const r = await approvalAttempt(
			sock,
			registration,
			// Asked again after a restart: the daemon's deadline keeps the time spent.
			tries ? { ...request, elapsedMs } : request,
			connected,
		);
		if (r.kind === "answer") {
			const decision = r.decision;
			if (!decision || typeof decision !== "object") return "";
			return JSON.stringify({
				hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
			});
		}
		// A new permission prompt can arrive while the service socket is being
		// replaced. Allow a brief startup window even on the first connection.
		connected ||= r.connected;
		if (!connected && tries >= 3) return "";
		const wait =
			APPROVAL_RETRY_MS[Math.min(tries, APPROVAL_RETRY_MS.length - 1)]!;
		if (now() + wait >= deadline) return "";
		await new Promise((r) => setTimeout(r, wait));
	}
}

const CLAUDE_CHILD_EVENTS = new Set([
	"SubagentStart",
	"PreToolUse",
	"PostToolUse",
	"SubagentStop",
]);

/** Reports a root turn boundary or collects inbox messages for one Claude child. */
export async function claudeSessionHook(
	raw: string,
	output: (context: string) => Promise<void>,
	sockPath?: string,
	pid = process.ppid,
	scope: "child" | "turn" = "child",
	timeoutMs = SESSION_HOOK_TIMEOUT_MS,
) {
	const deadline = Date.now() + Math.max(1, timeoutMs);
	const remaining = () => Math.max(1, deadline - Date.now());
	let input: HookInput;
	try {
		input = JSON.parse(raw) as HookInput;
	} catch {
		return;
	}
	const sessionId = str(input?.session_id);
	const key = str(input?.agent_id);
	const event = str(input?.hook_event_name);
	if (!sessionId || !event) return;
	if (scope === "turn") {
		if (
			input.agent_id ||
			!str(input.prompt_id) ||
			![
				"UserPromptSubmit",
				"PreToolUse",
				"PostToolUse",
				"Stop",
				"StopFailure",
			].includes(event)
		)
			return;
	} else if (!key || !CLAUDE_CHILD_EVENTS.has(event)) return;
	const toolName = str(input.tool_name);
	const pulseTool =
		scope === "child" &&
		event === "PreToolUse" &&
		!!toolName?.startsWith("mcp__pulsar__");
	const deny = () =>
		output(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason:
						"Pulsar could not verify this subagent for that tool. Ask the parent to make this call.",
				},
			}),
		);
	const path = sockPath ?? (await checkedSocketPath().catch(() => null));
	const socket = path ? await open(path, remaining()) : null;
	if (!socket) {
		if (pulseTool) await deny();
		return;
	}
	const deadlineTimer = setTimeout(() => socket.destroy(), remaining());
	deadlineTimer.unref();
	socket.setTimeout(Math.min(1500, remaining()), () => socket.destroy());
	const request = hookSocketClient(socket);
	try {
		const hello = await request("hello", {
			protocol: PROTOCOL_VERSION,
			version: "hook",
			registration: claudeRegistration(sessionId, pid, str(input.cwd)),
		});
		if (!hello || !("result" in hello)) {
			if (pulseTool) await deny();
			return;
		}
		if (scope === "turn") {
			const reply = await request("claude.turn.observe", {
				sessionId,
				pid,
				prompt: input.prompt_id,
				event,
			});
			if (
				reply &&
				"result" in reply &&
				(reply.result as { stop?: boolean })?.stop === true &&
				(event === "PreToolUse" || event === "PostToolUse")
			)
				await output(
					JSON.stringify({
						continue: false,
						stopReason: "Stopped by the Pulsar operator.",
						...(event === "PreToolUse" && {
							hookSpecificOutput: {
								hookEventName: event,
								permissionDecision: "deny",
								permissionDecisionReason: "Stopped by the Pulsar operator.",
							},
						}),
					}),
				);
			return;
		}
		const reply = await request("claude.subagent.collect", {
			sessionId,
			pid,
			key,
			event,
			...(pulseTool && { toolName, callId: str(input.tool_use_id) }),
		});
		const result =
			reply && "result" in reply
				? (reply.result as { context?: unknown; sourceProof?: unknown } | null)
				: null;
		const context = str(result?.context);
		const proof = str(result?.sourceProof);
		if (
			pulseTool &&
			(!proof ||
				!input.tool_input ||
				typeof input.tool_input !== "object" ||
				Array.isArray(input.tool_input))
		) {
			await deny();
			return;
		}
		if ((!context && !proof) || event === "SubagentStop") return;
		await output(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: event,
					...(context && { additionalContext: context }),
					...(proof && {
						updatedInput: {
							...(input.tool_input as Record<string, unknown>),
							sourceProof: proof,
						},
					}),
				},
			}),
		);
		if (context) await request("claude.subagent.confirm", {});
	} finally {
		clearTimeout(deadlineTimer);
		socket.destroy();
	}
}

/** The CLI entry: `pulsar hook <name>`. Always exits 0. */
export async function runHook(
	name: string | undefined,
	args: readonly string[] = [],
) {
	if (name === "antigravity-session") {
		const { antigravitySessionHook } = await import(
			"./harnesses/antigravity-session-hook.ts"
		);
		await antigravitySessionHook(
			await readStdin(),
			(result) =>
				new Promise<void>((resolve, reject) => {
					if (result === null) return resolve();
					process.stdout.write(`${JSON.stringify(result)}\n`, (err) =>
						err ? reject(err) : resolve(),
					);
				}),
		);
		process.exit(0);
	}
	const quit = () => process.exit(0);
	// Claude kills the hook when the terminal prompt is answered (Escape, No).
	for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, quit);
	const sessionHook = name === "claude-subagent" || name === "claude-turn";
	const hookTimeoutS = hookTimeoutArg(args);
	setTimeout(
		quit,
		sessionHook ? SESSION_HOOK_TIMEOUT_MS + 500 : giveUpMs(hookTimeoutS),
	).unref();
	// Claude went away (its terminal closed): nobody can use the decision.
	const parent = process.ppid;
	setInterval(() => {
		if (process.ppid !== parent) quit();
	}, PARENT_CHECK_MS).unref();
	if (name === "antigravity-permission") {
		try {
			const { antigravityPermissionHook } = await import(
				"./harnesses/antigravity-permission-hook.ts"
			);
			const out = await antigravityPermissionHook(await readStdin(), {
				hookTimeoutS,
			});
			if (out) process.stdout.write(`${out}\n`, quit);
			else quit();
		} catch {
			quit();
		}
		return;
	}
	if (name !== "claude-permission" && !sessionHook) quit();
	try {
		if (sessionHook) {
			const deadline = Date.now() + SESSION_HOOK_TIMEOUT_MS;
			await claudeSessionHook(
				await readStdin(SESSION_HOOK_TIMEOUT_MS),
				(context) =>
					new Promise<void>((resolve, reject) => {
						process.stdout.write(`${context}\n`, (error) =>
							error ? reject(error) : resolve(),
						);
					}),
				undefined,
				process.ppid,
				name === "claude-turn" ? "turn" : "child",
				Math.max(1, deadline - Date.now()),
			);
			return quit();
		}
		const out = await claudePermission(
			await readStdin(),
			undefined,
			hookTimeoutS,
		);
		if (out) process.stdout.write(`${out}\n`, quit);
		else quit();
	} catch {
		quit();
	}
}
