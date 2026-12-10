import { randomBytes } from "node:crypto";
import { validAcpModeId } from "../harnesses/acp-controls.ts";
import { recordedAntigravityMode } from "../harnesses/antigravity-mode.ts";
import {
	antigravityPane,
	submitAntigravityCommand,
	withAntigravityPane,
} from "../harnesses/antigravity-pane.ts";
import { codexLatestPlan } from "../harnesses/codex.ts";
import { codexControlReady, codexRpc } from "../harnesses/codex-rpc.ts";
import { driverFor } from "../harnesses/index.ts";
import {
	type ApiResult,
	opencodeRequest,
	opencodeServiceRunning,
} from "../harnesses/opencode-api.ts";
import {
	readScreen,
	type Screen,
	type ScreenHarness,
	stripAnsi,
} from "../harnesses/screens.ts";
import type {
	AgentModes,
	CommandCatalog,
	CommandEntry,
	ControlResult,
	ModeOption,
	YoloResult,
} from "../http/wire.ts";
import { processSnapshot } from "../processes.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import {
	capture,
	paneOf,
	panePid,
	sendKeys,
	type TmuxResult,
} from "../tmux.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import type { Acting, VerifiedUser } from "./acting.ts";
import {
	antigravityControlEntries,
	type InvokeSkill,
	runAntigravityCommand,
} from "./antigravity-controls.ts";
import type { Principal } from "./caller.ts";
import { type CatalogPorts, Catalogs } from "./catalog.ts";
import { CodexPlanAction } from "./codex-plan-action.ts";
import { invokeNativeSkill, nativeSkillNames } from "./native-skills.ts";
import { isLocalSubagentId, splitAddress } from "./pool.ts";
import { readRecordedMode } from "./recorded-mode.ts";
import type { Sessions } from "./sessions.ts";

/**
 * Agent modes and slash commands from the app (src/http/wire.ts
 * `AgentModes`, `CommandCatalog`, `ControlResult`).
 *
 * How each harness is driven (see docs in the PR and test/controls.test.ts):
 * - Claude Code: only its terminal. Its socket takes messages, never
 *   commands (it queues peers with slash commands off) and has no mode
 *   control, so Pulsar presses Shift+Tab in the agent's tmux pane, one press
 *   at a time, and reads the footer back after each; commands are typed
 *   into an empty input box and sent with Enter.
 * - Codex: the mode through the app-server daemon its TUI runs in
 *   (`thread/settings/update`; the TUI's footer follows, checked live);
 *   commands typed into its tmux pane.
 * - OpenCode: Shift+Tab in its pane, else its API (`/agent`; the terminal
 *   may not follow); server commands and skills through its API, the TUI's
 *   own commands typed into its pane.
 * - pi, omp: through the pulsar extension in the session (omp's plan mode;
 *   pi's extension commands, prompt templates and skills).
 *
 * Commands never go through message delivery: no inbox, no redelivery, so
 * a retry can never type a command twice, and a message from an agent that
 * starts with `/` is only ever text. Switching and running are acting ops
 * (Prove Human; on another machine its home node checks the proof).
 */

/** Everything outside the service, so tests run on fakes. */
export interface ControlPorts {
	pane(agent: Agent): Promise<string | null>;
	/** The pane with colours (`capture-pane -e`). */
	capture(pane: string): Promise<string | null>;
	keys(pane: string, keys: string[], rootPid?: number): Promise<TmuxResult>;
	text(pane: string, text: string): Promise<TmuxResult>;
	sleep(ms: number): Promise<void>;
	codexReady(): Promise<boolean>;
	codex(calls: Array<[string, unknown]>): Promise<unknown[]>;
	opencode(
		method: "GET" | "POST",
		path: string,
		body?: unknown,
	): Promise<ApiResult>;
	/** The last mode recorded in the agent’s own log. */
	recordedMode(agent: Agent): Promise<string | null>;
}

export const realControlPorts: ControlPorts = {
	async pane(agent) {
		if (agent.harness === "antigravity") return antigravityPane(agent);
		const pane = await paneOf(agent);
		// Typed keys go only to the agent's own terminal: never to a pane
		// whose process chain runs another agent first (a session started
		// from inside another agent's tool call inherits its tmux pane).
		return pane && agent.pid && (await paneOwnedBy(pane, agent.pid))
			? pane
			: null;
	},
	capture: async (pane) => capture(pane, { ansi: true }),
	keys: (pane, keys, rootPid) => sendKeys(pane, { keys }, { rootPid }),
	text: (pane, text) => sendKeys(pane, { text }),
	sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
	codexReady: () => codexControlReady(),
	codex: (calls) => codexRpc(calls, { experimental: true, timeoutMs: 8000 }),
	async opencode(method, path, body) {
		const table = await processSnapshot(2000, "user");
		if (!opencodeServiceRunning(table))
			return {
				ok: false,
				status: null,
				error: "OpenCode service is not running",
			};
		return opencodeRequest(table, method, path, {
			...(body !== undefined ? { body } : {}),
			timeoutMs: 20_000,
			lane: "user",
		});
	},
	async recordedMode(agent) {
		if (
			!agent.sessionId ||
			(agent.harness !== "claude" && agent.harness !== "codex")
		)
			return null;
		const where = await driverFor(agent.harness)?.transcript?.locate(agent);
		return where?.kind === "file"
			? readRecordedMode(agent.harness, where.path, agent.sessionId)
			: null;
	},
};

/** Up the agent's process tree from it to the pane's own process: no other harness on the way. */
export async function paneOwnedBy(pane: string, pid: number): Promise<boolean> {
	const root = await panePid(pane);
	if (!root) return false;
	if (pid === root) return true;
	const { driverForProcess } = await import("../harnesses/index.ts");
	const table = await processSnapshot(2000, "user");
	return ownsPane(pid, root, (p) => table.get(p), driverForProcess);
}

/**
 * The walk `paneOwnedBy` makes, on a process table: true when `root` is up
 * the chain from `pid` with no other agent between them. The direct parent
 * may be the same harness (a launcher that execs the real binary).
 */
export function ownsPane(
	pid: number,
	root: number,
	proc: (pid: number) => { ppid: number; args: string } | undefined,
	harnessOf: (args: string) => { id: string } | null,
): boolean {
	const own = harnessOf(proc(pid)?.args ?? "")?.id ?? null;
	let p = proc(pid)?.ppid;
	for (let hops = 0; p && p > 1 && hops < 8; hops++) {
		if (p === root) return true;
		const h = harnessOf(proc(p)?.args ?? "");
		if (h && !(hops === 0 && h.id === own)) return false;
		p = proc(p)?.ppid;
	}
	return false;
}

const plan: ModeOption = {
	id: "plan",
	label: "Plan",
	hint: "Researches and plans; changes nothing",
};

/** Each harness's modes. Claude Code's order is its Shift+Tab cycle. */
export const MODES: Record<string, ModeOption[]> = {
	claude: [
		{ id: "default", label: "Manual", hint: "Asks before edits and commands" },
		{
			id: "acceptEdits",
			label: "Accept edits",
			hint: "Edits files without asking",
		},
		plan,
		{
			id: "bypassPermissions",
			label: "Bypass permissions",
			hint: "Runs everything without asking (only if the session started with it)",
		},
		{ id: "auto", label: "Auto", hint: "Approves safe actions on its own" },
	],
	antigravity: [
		{ id: "default", label: "Default" },
		{ id: "accept-edits", label: "Accept edits" },
		plan,
	],
	codex: [{ id: "default", label: "Default" }, plan],
	opencode: [{ id: "build", label: "Build" }, plan],
	omp: [{ id: "default", label: "Default" }, plan],
};

/**
 * The reasoning effort Codex's own Shift+Tab applies for a mode: the
 * operator's config (`plan_mode_reasoning_effort` for Plan,
 * `model_reasoning_effort` otherwise), else the mode preset's.
 */
export function codexModeEffort(
	mode: string,
	presets:
		| { data?: Array<{ mode?: unknown; reasoning_effort?: unknown }> }
		| undefined,
	config: Record<string, unknown> | undefined,
): string | null {
	const key =
		mode === "plan" ? "plan_mode_reasoning_effort" : "model_reasoning_effort";
	const configured = config?.[key];
	if (typeof configured === "string" && configured) return configured;
	const preset = presets?.data?.find((p) => p.mode === mode)?.reasoning_effort;
	return typeof preset === "string" ? preset : null;
}

/** Modes that run tools without asking: never passed through mid-turn. */
const PERMISSIVE = new Set(["bypassPermissions", "auto", "dontAsk"]);

/** Shift+Tab presses before giving up (Claude has at most five modes in its cycle). */
const MAX_PRESSES = 6;
/** How long a key press has to show on screen, and how often to look. */
const SETTLE_MS = 1500;
const POLL_MS = 100;

const NOT_IN_TMUX =
	"The agent does not run in tmux, so Pulsar cannot reach its terminal.";
const FOLDER_GUESS =
	"OpenCode has not confirmed which session is open in this folder.";
const NO_EXTENSION = "The pulsar extension is not connected in this session.";
/** How long an extension has to answer. */
const EXTENSION_TIMEOUT_MS = 5000;

/** Harnesses whose screen Pulsar can read (and so type into safely). */
const SCREENS: ReadonlySet<string> = new Set([
	"claude",
	"codex",
	"opencode",
	"pi",
	"omp",
	"antigravity",
]);

/** Remote agents: their home node answers (federation). */
export interface RemoteControls {
	modes(address: string, as?: Principal): Promise<AgentModes>;
	commands(address: string, as?: Principal): Promise<CommandCatalog>;
}

/** A `/name args` line, checked: one line, a command name. */
export function parseCommand(
	line: string,
): { name: string; args: string } | null {
	if (typeof line !== "string" || line.length > 4000) return null;
	// One line, printable: no newline submits early, no escape drives the TUI.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
	if (/[\x00-\x1f\x7f]/.test(line)) return null;
	const m = /^\/([A-Za-z0-9][A-Za-z0-9:_.-]{0,127})(?: +(.*))?$/.exec(line);
	if (!m) return null;
	return { name: m[1]!, args: (m[2] ?? "").trim() };
}

/**
 * The modes passed between `from` and `to` on Claude Code's Shift+Tab cycle
 * (as if every mode were available: the real cycle only skips some).
 */
export function claudePath(from: string, to: string): string[] {
	const order = MODES.claude!.map((m) => m.id);
	const i = order.indexOf(from);
	const j = order.indexOf(to);
	if (i < 0 || j < 0) return [];
	const out: string[] = [];
	for (let k = (i + 1) % order.length; k !== j; k = (k + 1) % order.length)
		out.push(order[k]!);
	return out;
}

export class Controls {
	private readonly invokeSkill?: InvokeSkill;
	private readonly hasAntigravityHook?: (agent: Agent) => boolean;
	remote: RemoteControls | null = null;
	readonly catalogs: Catalogs;
	private readonly lookup: (id: string) => Agent | undefined;
	private readonly sessions: Pick<Sessions, "extensionFor">;
	private readonly commandChild?: (id: string) => Promise<Agent | undefined>;
	private readonly machineId?: () => string;
	private readonly ports: ControlPorts;
	private pending = new Map<
		string,
		{ agentId: string; resolve: (r: Record<string, unknown> | null) => void }
	>();

	private readonly codexPlans: CodexPlanAction | undefined;
	private readonly checkGuardrail?: (
		cmd: string,
	) => import("../http/wire.ts").GuardrailHit | null;
	private readonly yolo?: {
		get: (agentId: string) => boolean;
		set: (agentId: string, enabled: boolean, actor: Principal) => YoloResult;
	};

	constructor(deps: {
		lookup: (id: string) => Agent | undefined;
		commandChild?: (id: string) => Promise<Agent | undefined>;
		machineId?: () => string;
		sessions: Pick<Sessions, "extensionFor">;
		acting?: Acting;
		store?: Store;
		invokeSkill?: InvokeSkill;
		hasAntigravityHook?: (agent: Agent) => boolean;
		checkGuardrail?: (
			cmd: string,
		) => import("../http/wire.ts").GuardrailHit | null;
		yolo?: {
			get: (agentId: string) => boolean;
			set: (agentId: string, enabled: boolean, actor: Principal) => YoloResult;
		};
		ports?: Partial<ControlPorts>;
		catalog?: Partial<CatalogPorts>;
	}) {
		this.lookup = deps.lookup;
		this.commandChild = deps.commandChild;
		this.machineId = deps.machineId;
		this.invokeSkill = deps.invokeSkill;
		this.hasAntigravityHook = deps.hasAntigravityHook;
		this.checkGuardrail = deps.checkGuardrail;
		this.yolo = deps.yolo;
		this.sessions = deps.sessions;
		this.ports = { ...realControlPorts, ...deps.ports };
		if (deps.store) {
			const codexPlans = new CodexPlanAction(
				{
					codex: this.ports.codex,
					codexReady: this.ports.codexReady,
					readPlan: codexLatestPlan,
				},
				deps.store,
			);
			this.codexPlans = codexPlans;
			deps.acting?.register("agents.plan", async ({ agent, params }) => {
				const planId = (params as { planId?: unknown } | null)?.planId;
				if (typeof planId !== "string" || !/^[a-f0-9]{64}$/.test(planId))
					throw new RpcError(
						"bad_request",
						"planId must identify a Codex plan",
					);
				return codexPlans.implement(this.local(agent!), planId);
			});
		}
		this.catalogs = new Catalogs({
			opencode: this.ports.opencode,
			extension: (agent) => this.askExtension(agent, { kind: "commands" }),
			...deps.catalog,
		});
		deps.acting?.register("agents.mode", async ({ agent, params }) => {
			const local = this.local(agent!);
			return this.setMode(local, modeParam(params, local.meta.acp === "1"));
		});
		deps.acting?.register("agents.yolo", async ({ agent, params, user }) => {
			const enabled = (params as { enabled?: unknown } | null)?.enabled;
			if (typeof enabled !== "boolean")
				throw new RpcError("bad_request", "enabled must be a boolean");
			const local = this.local(agent!);
			if (!this.yolo)
				throw new RpcError("unsupported", "YOLO auto-approve is unavailable");
			return this.yolo.set(local.id, enabled, user);
		});
		deps.acting?.register("agents.command", async ({ agent, params, user }) => {
			const line = lineParam(params);
			const hit = this.checkGuardrail?.(line);
			if (hit?.action === "deny") {
				throw new RpcError(
					"forbidden",
					hit.reason
						? `Blocked by Pulsar guardrail (${hit.pattern}): ${hit.reason}`
						: `Blocked by Pulsar guardrail (${hit.pattern})`,
				);
			}
			return this.run(await this.localCommand(agent!), line, user);
		});
	}

	private local(id: string): Agent {
		const agent = this.lookup(id);
		if (!agent || agent.status === "gone")
			throw new RpcError("not_found", `no agent ${id}`);
		return agent;
	}

	private async localCommand(id: string) {
		if (!isLocalSubagentId(id)) return this.local(id);
		const child = await this.commandChild?.(id);
		if (!child) throw new RpcError("not_found", `no command target ${id}`);
		return child;
	}

	// ---- reads ----

	/** `GET /agents/:id/modes`. Callers authorize first. */
	async modes(agentId: string, as?: Principal): Promise<AgentModes> {
		const agent = this.lookup(agentId);
		if (!agent) {
			if (this.remote && agentId.includes("/"))
				return this.remote.modes(agentId, as);
			throw new RpcError("not_found", `no agent ${agentId}`);
		}
		const [modes, codexPlan] = await Promise.all([
			this.readModes(agent),
			this.codexPlans?.read(agent),
		]);
		const yolo = this.yolo?.get(agent.id) ?? false;
		const canYolo = !!this.yolo && this.canYolo(agent);
		return {
			...modes,
			...(codexPlan ? { codexPlan } : {}),
			...(yolo ? { yolo: true } : {}),
			...(canYolo ? { canYolo: true } : {}),
		};
	}

	private canYolo(agent: Agent): boolean {
		if (agent.status === "gone" || isFolderGuess(agent)) return false;
		if (agent.meta.acp === "1") return !!this.sessions.extensionFor(agent.id);
		if (["claude", "antigravity", "codex", "opencode"].includes(agent.harness))
			return true;
		if (agent.harness === "omp" || agent.harness === "pi")
			return !!this.sessions.extensionFor(agent.id);
		return false;
	}

	/** `GET /agents/:id/commands`. Callers authorize first. */
	async commands(agentId: string, as?: Principal): Promise<CommandCatalog> {
		const address = splitAddress(agentId);
		const localAddress = address && address.machineId === this.machineId?.();
		const id = localAddress ? address.localId : agentId;
		if (address && !localAddress && this.remote)
			return this.remote.commands(agentId, as);
		const agent = isLocalSubagentId(id)
			? await this.commandChild?.(id)
			: this.lookup(id);
		if (!agent) throw new RpcError("not_found", `no agent ${agentId}`);
		if (isFolderGuess(agent))
			return {
				agentId: agent.id,
				harness: agent.harness,
				commands: [],
				runnable: false,
				reason: FOLDER_GUESS,
			};
		if (agent.meta.acp === "1" || agent.meta.acpChildCommands === "1") {
			const response = await this.askExtension(agent, { kind: "commands" });
			const commands = Array.isArray(response?.commands)
				? (response.commands as CommandEntry[])
				: [];
			const runnable =
				response?.result === "ok" &&
				response.runnable === true &&
				commands.length > 0;
			return {
				agentId,
				harness: agent.harness,
				commands,
				runnable,
				...(runnable
					? {}
					: {
							reason: response
								? String(
										response.detail ??
											"The session has no advertised ACP commands.",
									)
								: NO_EXTENSION,
						}),
			};
		}
		if (agent.harness === "opencode" && agent.meta.subagentOf) {
			const exact = await this.opencodeSession(agent);
			if (!exact)
				return {
					agentId: agent.id,
					harness: agent.harness,
					commands: [],
					runnable: false,
					reason: "OpenCode did not confirm this child session.",
				};
			const catalog = await this.catalogs.list(agent);
			const entries = catalog.commands;
			if (!catalog.openCodeActions?.has("status"))
				entries.push({
					name: "status",
					source: "builtin",
					description: "Show this child session’s OpenCode service status",
				});
			return {
				agentId: agent.id,
				harness: agent.harness,
				commands: entries,
				runnable: entries.length > 0,
			};
		}
		const commands = await this.catalogs.list(agent);
		if (agent.status === "gone")
			return {
				agentId: agent.id,
				harness: agent.harness,
				commands: commands.commands,
				runnable: false,
				reason: "The agent is gone.",
			};
		if (
			(agent.harness === "claude" || agent.harness === "codex") &&
			!(await this.ports.pane(agent))
		) {
			const skills = await nativeSkillNames(agent, commands, this.ports.codex);
			const entries = commands.commands.map((entry) =>
				entry.skill && !entry.terminalOnly && skills.has(entry.name)
					? entry
					: { ...entry, terminalOnly: true },
			);
			const runnable = entries.some((entry) => !entry.terminalOnly);
			return {
				agentId: agent.id,
				harness: agent.harness,
				commands: entries,
				runnable,
				...(commands.stale && { stale: true }),
				...(!runnable && { reason: NOT_IN_TMUX }),
			};
		}
		if (agent.harness === "antigravity") {
			const pane = await this.ports.pane(agent);
			return {
				agentId: agent.id,
				harness: agent.harness,
				runnable: true,
				commands: await antigravityControlEntries(
					agent,
					commands.commands,
					!!pane,
					this.hasAntigravityHook?.(agent),
				),
				...(commands.stale ? { stale: true } : {}),
			};
		}
		if (agent.harness === "pi" || agent.harness === "omp") {
			const pane = !agent.meta.subagentOf && (await this.ports.pane(agent));
			const extension = this.sessions.extensionFor(agent.id);
			const entries = commands.commands.map((entry) => {
				if (pane) {
					if (entry.skill && entry.terminalOnly && entry.source !== "builtin")
						return { ...entry, terminalOnly: false };
					return entry;
				}
				if (
					extension &&
					entry.source !== "builtin" &&
					(agent.harness === "pi" ||
						entry.skill ||
						entry.argumentChoices?.length)
				)
					return entry;
				return { ...entry, terminalOnly: true };
			});
			const runnable = entries.some((entry) => !entry.terminalOnly);
			return {
				agentId: agent.id,
				harness: agent.harness,
				commands: entries,
				runnable,
				...(commands.stale ? { stale: true } : {}),
				...(!runnable && {
					reason:
						extension && !commands.extensionCatalogAvailable
							? "The connected extension did not provide this session’s commands or skills."
							: NOT_IN_TMUX,
				}),
			};
		}
		if (
			agent.harness === "opencode" &&
			agent.sessionId &&
			!(await this.ports.pane(agent))
		) {
			const actions = commands.openCodeActions;
			const nativeStatus =
				!actions?.has("status") && !!(await this.opencodeSession(agent));
			const entries = commands.commands.map((entry) => {
				if (actions?.has(entry.name)) return entry;
				if (
					nativeStatus &&
					entry.name === "status" &&
					entry.source === "builtin"
				)
					return {
						name: entry.name,
						source: entry.source,
						description: "Show the session’s OpenCode service status",
					};
				return { ...entry, terminalOnly: true };
			});
			const runnable = entries.some((entry) => !entry.terminalOnly);
			return {
				agentId: agent.id,
				harness: agent.harness,
				commands: entries,
				runnable,
				...(commands.stale && { stale: true }),
				...(!runnable && { reason: NOT_IN_TMUX }),
			};
		}
		const how = await this.commandPath(agent);
		return {
			agentId: agent.id,
			harness: agent.harness,
			commands: commands.commands,
			runnable: how.ok,
			...(how.ok ? {} : { reason: how.reason }),
			...(commands.stale ? { stale: true } : {}),
		};
	}

	/** Whether commands can run for this agent at all, and why not. */
	private async commandPath(
		agent: Agent,
	): Promise<{ ok: true } | { ok: false; reason: string }> {
		if (agent.status === "gone")
			return { ok: false, reason: "The agent is gone." };
		if (agent.harness === "antigravity" && agent.sessionId) return { ok: true };
		if (agent.harness === "opencode" && agent.sessionId) return { ok: true };
		if (!SCREENS.has(agent.harness))
			return {
				ok: false,
				reason: "Pulsar cannot run commands for this harness.",
			};
		return (await this.ports.pane(agent))
			? { ok: true }
			: { ok: false, reason: NOT_IN_TMUX };
	}

	private async screen(pane: string, harness: string): Promise<Screen | null> {
		if (!SCREENS.has(harness)) return null;
		const text = await this.ports.capture(pane);
		return text === null ? null : readScreen(harness as ScreenHarness, text);
	}

	private async readModes(agent: Agent): Promise<AgentModes> {
		if (isFolderGuess(agent))
			return {
				agentId: agent.id,
				modes: [],
				current: null,
				live: false,
				canSwitch: false,
				reason: FOLDER_GUESS,
			};
		if (agent.meta.acp === "1") {
			const response = await this.askExtension(agent, { kind: "mode.get" });
			const modes = Array.isArray(response?.modes)
				? (response.modes as ModeOption[])
				: [];
			const current = validAcpModeId(response?.mode) ? response.mode : null;
			const canSwitch =
				response?.result === "ok" &&
				response.canSwitch === true &&
				modes.length > 0;
			return {
				agentId: agent.id,
				modes,
				current,
				live: current !== null && response?.result === "ok",
				canSwitch,
				...(canSwitch
					? {}
					: {
							reason: String(
								response?.detail ??
									(response
										? "The session has no advertised ACP modes."
										: NO_EXTENSION),
							),
						}),
			};
		}
		const modes = MODES[agent.harness] ?? [];
		const base = { agentId: agent.id, modes };
		if (modes.length === 0)
			return {
				...base,
				current: null,
				live: false,
				canSwitch: false,
				reason: "This harness has no modes Pulsar can switch.",
			};
		const logged = () => this.ports.recordedMode(agent).catch(() => null);

		if (agent.harness === "omp") {
			if (!this.sessions.extensionFor(agent.id))
				return {
					...base,
					current: null,
					live: false,
					canSwitch: false,
					reason: NO_EXTENSION,
				};
			const r = await this.askExtension(agent, { kind: "mode.get" });
			const mode = typeof r?.mode === "string" ? r.mode : null;
			const choices =
				r?.vibe === true
					? [
							...modes,
							{
								id: "vibe",
								label: "Vibe",
								hint: "Delegate work to worker sessions",
							},
						]
					: modes;
			const reported = r?.result === "ok" && mode !== null;
			const canSwitch =
				reported && r.canSwitch !== false && agent.status !== "busy";
			return {
				...base,
				modes: choices,
				current: mode,
				live: reported,
				canSwitch,
				...(!canSwitch && {
					reason: String(
						r?.detail ??
							(reported && agent.status === "busy"
								? "Switch modes when the session is idle."
								: "The connected extension did not report this session’s mode."),
					),
				}),
			};
		}

		const pane = await this.ports.pane(agent);
		const s = pane ? await this.screen(pane, agent.harness) : null;
		if (agent.harness === "antigravity") {
			const current = s?.recognized
				? s.mode
				: await recordedAntigravityMode(agent);
			const canSwitch =
				!!s?.recognized &&
				!!s.mode &&
				!s.busy &&
				agent.status !== "busy" &&
				s.input === "empty";
			return {
				...base,
				current,
				canSwitch,
				live: !!s?.recognized && !!s.mode,
				...(current === "auto"
					? { modes: [...modes, { id: "auto", label: "Auto" }] }
					: {}),
				...(!canSwitch
					? {
							reason: pane
								? "Switch modes at an idle, empty Antigravity prompt."
								: NOT_IN_TMUX,
						}
					: {}),
			};
		}
		const busyCodex = agent.harness === "codex" && agent.status === "busy";
		if (s?.recognized && s.mode) {
			const reason =
				s.input === "draft"
					? "Someone has unsent text in the agent's terminal."
					: busyCodex
						? "Codex runs a turn; switch when it is idle."
						: undefined;
			return {
				...base,
				current: s.mode,
				live: true,
				canSwitch: !reason,
				...(reason && { reason }),
			};
		}

		if (
			!pane &&
			agent.harness === "codex" &&
			agent.sessionId &&
			(await this.ports.codexReady())
		)
			return {
				...base,
				current: await logged(),
				live: false,
				canSwitch: !busyCodex,
				...(busyCodex && {
					reason: "Codex runs a turn; switch when it is idle.",
				}),
			};

		if (!pane && agent.harness === "opencode" && agent.sessionId) {
			const r = await this.ports.opencode(
				"GET",
				`/api/session/${encodeURIComponent(agent.sessionId)}`,
			);
			const current = r.ok ? opencodeAgentOf(r.body) : null;
			if (r.ok)
				return {
					...base,
					current,
					live: current !== null,
					canSwitch: true,
					note: "Switching may not update the terminal view.",
				};
		}

		return {
			...base,
			current: await logged(),
			live: false,
			canSwitch: false,
			reason: pane
				? "The terminal shows a dialog or menu; switch when it is back at the prompt."
				: NOT_IN_TMUX,
		};
	}

	// ---- mode switch ----

	/** Switches an agent's mode (the `agents.mode` acting op). */
	async setMode(agent: Agent, target: string): Promise<ControlResult> {
		const done = (r: Omit<ControlResult, "agentId">): ControlResult => ({
			agentId: agent.id,
			...r,
		});
		if (isFolderGuess(agent))
			return done({
				result: "unsupported",
				via: "opencode",
				detail: FOLDER_GUESS,
			});
		if (agent.meta.acp === "1")
			return done(
				await this.acpAction(agent, { kind: "mode.set", mode: target }, "mode"),
			);
		const modes = MODES[agent.harness] ?? [];
		// Availability of Auto depends on the user's native sandbox and account.
		// A visible Auto mode can be reported, but cannot be inferred for another session.
		if (agent.harness === "antigravity" && target === "auto") {
			const pane = await this.ports.pane(agent);
			if (pane && (await this.screen(pane, agent.harness))?.mode === "auto")
				return done({ result: "ok", via: "tmux", mode: "auto" });
		}
		if (
			!(agent.harness === "omp" && target === "vibe") &&
			!modes.some((m) => m.id === target)
		)
			return done({
				result: "unsupported",
				via: agent.harness,
				detail: modes.length
					? `${agent.harness} has no mode ${target}`
					: "This harness has no modes Pulsar can switch.",
			});

		if (agent.harness === "omp") {
			if (!this.sessions.extensionFor(agent.id))
				return done({
					result: "unsupported",
					via: "extension",
					detail: NO_EXTENSION,
				});
			if (agent.status === "busy")
				return done({
					result: "busy",
					via: "extension",
					detail: "Switch modes when the session is idle.",
				});
			const r = await this.askExtension(agent, {
				kind: target === "vibe" ? "mode.vibe.set" : "mode.set",
				mode: target,
			});
			return done(extensionOutcome(r, "mode"));
		}

		if (agent.harness === "codex") {
			// The TUI refuses a switch during a turn; so does Pulsar.
			if (agent.status === "busy")
				return done({
					result: "busy",
					via: "codex",
					detail: "Codex runs a turn; switch when it is idle.",
				});
			// In its pane, Shift+Tab is exactly what the operator would press;
			// the app-server otherwise, with the same per-mode effort.
			if (
				agent.sessionId &&
				!(await this.ports.pane(agent)) &&
				(await this.ports.codexReady())
			)
				return done(await this.codexSet(agent, target));
		}

		if (agent.harness === "opencode" && agent.sessionId) {
			const pane = await this.ports.pane(agent);
			if (!pane) return done(await this.opencodeSet(agent, target));
		}

		const pane = await this.ports.pane(agent);
		if (!pane || !SCREENS.has(agent.harness))
			return done({ result: "unsupported", via: "tmux", detail: NOT_IN_TMUX });
		return done(
			await (agent.harness === "antigravity"
				? withAntigravityPane(agent.id, () => this.cycle(agent, pane, target))
				: this.cycle(agent, pane, target)),
		);
	}

	/**
	 * Presses Shift+Tab until the footer shows `target`, reading the screen
	 * after every press. Stops on a screen it does not know, after a full
	 * turn of the cycle (the mode is not on it), or after MAX_PRESSES.
	 */
	private async cycle(
		agent: Agent,
		pane: string,
		target: string,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "tmux";
		const first = await this.screen(pane, agent.harness);
		if (!first?.recognized || !first.mode)
			return {
				result: "blocked",
				via,
				detail: "The terminal shows a dialog or menu, not the prompt.",
			};
		if (
			agent.harness === "antigravity" &&
			(first.busy || agent.status === "busy")
		)
			return {
				result: "busy",
				via,
				detail: "Switch modes when the session is idle.",
			};
		if (first.mode === target) return { result: "ok", via, mode: target };
		if (first.input === "draft")
			return {
				result: "busy",
				via,
				detail: "Someone has unsent text in the agent's terminal.",
			};
		if (
			agent.harness === "claude" &&
			agent.status === "busy" &&
			(PERMISSIVE.has(target) ||
				!MODES.claude!.some((m) => m.id === first.mode) ||
				claudePath(first.mode, target).some((m) => PERMISSIVE.has(m)))
		)
			return {
				result: "busy",
				via,
				detail: `Switching to ${target} now would pass through or land in a mode that runs tools without asking; switch when the agent is idle.`,
			};
		let mode = first.mode;
		for (let press = 0; press < MAX_PRESSES; press++) {
			if (agent.harness === "antigravity") {
				const now = await this.screen(pane, agent.harness);
				if (
					!agent.pid ||
					(await this.ports.pane(agent)) !== pane ||
					!now?.recognized ||
					now.mode !== mode ||
					now.busy ||
					now.input !== "empty"
				)
					return {
						result: "blocked",
						via,
						detail: "The Antigravity session or prompt changed.",
					};
			}
			const sent = await this.ports.keys(
				pane,
				["BTab"],
				agent.harness === "antigravity" ? (agent.pid ?? undefined) : undefined,
			);
			if (!sent.ok) return { result: "failed", via, detail: sent.error };
			const now = await this.until(pane, agent.harness, (s) => s.mode !== mode);
			if (!now?.recognized || !now.mode)
				return {
					result: "blocked",
					via,
					detail: `The terminal stopped showing the prompt (last seen in ${mode}).`,
					mode,
				};
			if (now.mode === mode)
				return {
					result: "failed",
					via,
					detail: "The mode did not change after Shift+Tab.",
					mode,
				};
			mode = now.mode;
			if (mode === target) return { result: "ok", via, mode };
			if (mode === first.mode)
				return {
					result: "unsupported",
					via,
					detail: `${target} is not available in this session.`,
					mode,
				};
		}
		return { result: "failed", via, detail: `Did not reach ${target}.`, mode };
	}

	/** Reads the screen until `done` holds or SETTLE_MS passes; the last screen read. */
	private async until(
		pane: string,
		harness: string,
		done: (s: Screen) => boolean,
	): Promise<Screen | null> {
		let s: Screen | null = null;
		for (let waited = 0; waited <= SETTLE_MS; waited += POLL_MS) {
			await this.ports.sleep(POLL_MS);
			s = await this.screen(pane, harness);
			if (!s?.recognized || done(s)) return s;
		}
		return s;
	}

	private async codexSet(
		agent: Agent,
		target: string,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "codex-app-server";
		try {
			const threadId = agent.sessionId!;
			const [read, presets, config] = (await this.ports.codex([
				["thread/read", { threadId }],
				["collaborationMode/list", {}],
				["config/read", { cwd: agent.cwd }],
			])) as [
				{ thread?: { model?: unknown } } | undefined,
				(
					| { data?: Array<{ mode?: unknown; reasoning_effort?: unknown }> }
					| undefined
				),
				{ config?: Record<string, unknown> } | undefined,
			];
			const model = read?.thread?.model;
			const effort = codexModeEffort(target, presets, config?.config);
			if (typeof model !== "string" || !model)
				return {
					result: "failed",
					via,
					detail: "Codex did not say which model the thread uses.",
				};
			await this.ports.codex([
				[
					"thread/settings/update",
					{
						threadId,
						collaborationMode: {
							mode: target,
							settings: {
								model,
								reasoning_effort: effort,
								developer_instructions: null,
							},
						},
					},
				],
			]);
		} catch (e) {
			return { result: "failed", via, detail: (e as Error).message };
		}
		// Read it back from the terminal when there is one.
		const pane = await this.ports.pane(agent);
		if (pane) {
			const s = await this.until(pane, "codex", (x) => x.mode === target);
			if (s?.recognized && s.mode !== target)
				return {
					result: "failed",
					via,
					detail: "The terminal still shows the old mode.",
					mode: s.mode,
				};
		}
		return { result: "ok", via, mode: target };
	}

	private async opencodeSet(
		agent: Agent,
		target: string,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "opencode-api";
		const path = `/api/session/${encodeURIComponent(agent.sessionId!)}`;
		const r = await this.ports.opencode("POST", `${path}/agent`, {
			agent: target,
		});
		if (!r.ok) return { result: "failed", via, detail: r.error };
		const back = await this.ports.opencode("GET", path);
		const mode = back.ok ? opencodeAgentOf(back.body) : null;
		return mode === target
			? {
					result: "ok",
					via,
					mode,
					detail: "Switching may not update the terminal view.",
				}
			: {
					result: "failed",
					via,
					detail: "OpenCode did not take the new agent.",
					mode,
				};
	}

	// ---- commands ----

	/** Runs a `/name args` line (the `agents.command` acting op). */
	async run(
		agent: Agent,
		line: string,
		user?: VerifiedUser,
	): Promise<ControlResult> {
		const done = (r: Omit<ControlResult, "agentId">): ControlResult => ({
			agentId: agent.id,
			...r,
		});
		const cmd = parseCommand(line);
		if (!cmd)
			return done({
				result: "failed",
				via: "pulsar",
				detail: "A command is one line: / and a name, then its arguments.",
			});

		if (isFolderGuess(agent))
			return done({
				result: "unsupported",
				via: "opencode",
				detail: FOLDER_GUESS,
			});
		if (agent.meta.acp === "1" || agent.meta.acpChildCommands === "1")
			return done(
				await this.acpAction(agent, { kind: "command", line }, "command"),
			);

		if (agent.harness === "antigravity" && agent.sessionId) {
			const { commands } = await this.catalogs.list(agent);
			if (commands.some((c) => c.name === cmd.name && c.terminalOnly)) {
				const pane = await this.ports.pane(agent);
				if (pane) {
					const receipt = await submitAntigravityCommand(agent, line);
					return done({
						result: receipt.ok
							? "ok"
							: receipt.uncertain
								? "failed"
								: "blocked",
						via: receipt.via,
						detail: receipt.detail,
					});
				}
			}
			return runAntigravityCommand(
				agent,
				cmd,
				this.catalogs,
				this.invokeSkill,
				user,
				this.hasAntigravityHook,
			);
		}

		if (agent.harness === "pi" || agent.harness === "omp") {
			// A native child can stay listed as running between host turns.
			// Its exact extension checks isIdle immediately before the action.
			if (!agent.meta.subagentOf && agent.status === "busy")
				return done({
					result: "busy",
					via: "pulsar",
					detail: "Send the command when the session is idle.",
				});
			const pane = !agent.meta.subagentOf && (await this.ports.pane(agent));
			if (this.sessions.extensionFor(agent.id)) {
				const { commands } = await this.catalogs.list(agent);
				const entry = commands.find((c) => c.name === cmd.name);
				if (entry?.source === "agent" && entry.argumentChoices?.length) {
					// Preserve the native picker and shorthand model aliases inside tmux.
					if (
						pane &&
						(!cmd.args || (cmd.name === "model" && !cmd.args.includes("/")))
					)
						return done(await this.type(agent, pane, line));
					const r = await this.askExtension(agent, { kind: "setting", line });
					return done(extensionOutcome(r, "command"));
				}
				if (
					entry &&
					entry.source !== "builtin" &&
					(agent.harness === "pi" ||
						(!pane && entry.skill && !entry.terminalOnly))
				) {
					const r = await this.askExtension(agent, { kind: "command", line });
					return done(extensionOutcome(r, "command"));
				}
			}
			if (agent.meta.subagentOf)
				return done({
					result: "unsupported",
					via: "extension",
					detail: "The child session does not offer this command.",
				});
			return pane
				? done(await this.type(agent, pane, line))
				: done({ result: "unsupported", via: "tmux", detail: NOT_IN_TMUX });
		}

		if (agent.harness === "opencode" && agent.sessionId) {
			const api = await this.opencodeCommand(agent, cmd);
			if (api) return done(api);
			if (agent.meta.subagentOf) {
				if (cmd.name === "status" && !cmd.args)
					return done(await this.opencodeStatus(agent));
				return done({
					result: "unsupported",
					via: "opencode-api",
					detail: "OpenCode does not offer this child command.",
				});
			}
		}

		const pane = SCREENS.has(agent.harness)
			? await this.ports.pane(agent)
			: null;
		if (
			!pane &&
			agent.harness === "opencode" &&
			agent.sessionId &&
			cmd.name === "status" &&
			!cmd.args
		)
			return done(await this.opencodeStatus(agent));
		if (!pane && (agent.harness === "claude" || agent.harness === "codex")) {
			const listed = await this.catalogs.list(agent, true);
			const entry = listed.commands.find((c) => c.name === cmd.name);
			if (entry?.skill && !entry.terminalOnly)
				return done(
					await invokeNativeSkill(
						agent,
						entry,
						cmd.args,
						listed,
						this.ports.codex,
						this.invokeSkill,
						user,
					),
				);
			return done({ result: "unsupported", via: "tmux", detail: NOT_IN_TMUX });
		}
		let typed = line;
		if (agent.harness === "codex") {
			// Codex runs skills as `$name` mentions, not slash commands.
			const list = await this.catalogs.list(agent);
			const entry = list.commands.find((c) => c.name === cmd.name);
			if (entry?.skill) typed = `$${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}`;
		}

		if (!pane) {
			const how = await this.commandPath(agent);
			return done({
				result: "unsupported",
				via: "tmux",
				detail: how.ok ? NOT_IN_TMUX : how.reason,
			});
		}
		return done(await this.type(agent, pane, typed));
	}

	/** Types `line` into an empty input box, checks it arrived, presses Enter. */
	private async type(
		agent: Agent,
		pane: string,
		line: string,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "tmux";
		const s = await this.screen(pane, agent.harness);
		if (!s?.recognized)
			return {
				result: "blocked",
				via,
				detail: "The terminal shows a dialog or menu, not the prompt.",
			};
		if (s.busy)
			return {
				result: "busy",
				via,
				detail: "Send the command when the session is idle.",
			};
		if (s.input !== "empty")
			return {
				result: "busy",
				via,
				detail: "Someone has unsent text in the agent's terminal.",
			};
		const sent = await this.ports.text(pane, line);
		if (!sent.ok) return { result: "failed", via, detail: sent.error };
		// The line must be in the input box before Enter sends it (compared
		// as plain text: the TUI may colour the name, wrap a long line).
		const flat = (t: string) => stripAnsi(t).replace(/\s+/g, "");
		const want = flat(line).slice(0, 80);
		let shown: Screen | null = null;
		for (let waited = 0; waited <= SETTLE_MS; waited += POLL_MS) {
			await this.ports.sleep(POLL_MS);
			const text = await this.ports.capture(pane);
			shown =
				text === null ? null : readScreen(agent.harness as ScreenHarness, text);
			if (!shown?.recognized) break;
			if (shown.input === "draft" && text !== null && flat(text).includes(want))
				break;
			shown = null;
		}
		if (!shown?.recognized || shown.input !== "draft") {
			// Take back what was typed, so the box is as it was.
			await this.ports.keys(pane, Array(line.length).fill("BSpace"));
			return {
				result: "failed",
				via,
				detail:
					"The typed command did not show in the terminal; Enter was not pressed and the text was taken back.",
			};
		}
		const enter = await this.ports.keys(pane, ["Enter"]);
		return enter.ok
			? { result: "ok", via }
			: { result: "failed", via, detail: enter.error };
	}

	/** OpenCode: server commands and skills through its API; null when the TUI must run it. */
	private async opencodeSession(agent: Agent) {
		if (!agent.sessionId || agent.status === "gone") return null;
		const response = await this.ports.opencode(
			"GET",
			`/api/session/${encodeURIComponent(agent.sessionId)}`,
		);
		const session = response.ok ? opencodeObject(response.body) : null;
		if (session?.id !== agent.sessionId) return null;
		if (
			agent.meta.subagentOf &&
			(!agent.meta.openCodeChildParent ||
				session.parentID !== agent.meta.openCodeChildParent ||
				(opencodeObject(session.location)?.directory ?? session.directory) !==
					agent.cwd)
		)
			return null;
		return session;
	}

	private async opencodeStatus(
		agent: Agent,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "opencode-api";
		const session = await this.opencodeSession(agent);
		if (!session)
			return {
				result: "unsupported",
				via,
				detail: "OpenCode did not confirm this session.",
			};
		const active = await this.ports.opencode("GET", "/api/session/active");
		const sessions = active.ok ? opencodeObject(active.body) : null;
		if (!sessions)
			return {
				result: "failed",
				via,
				detail: "OpenCode did not report active sessions.",
			};
		const current = sessions[agent.sessionId!];
		const state = opencodeObject(current)?.type;
		const detail = [
			state === "running"
				? "A turn is running on the OpenCode service."
				: current === undefined
					? "No active turn on the OpenCode service."
					: "The OpenCode service reports activity for this session.",
			typeof session.agent === "string" &&
				`Agent: ${session.agent.slice(0, 120)}`,
		]
			.filter(Boolean)
			.join("\n");
		return { result: "ok", via, detail };
	}

	private async opencodeCommand(
		agent: Agent,
		cmd: { name: string; args: string },
	): Promise<Omit<ControlResult, "agentId"> | null> {
		const via = "opencode-api";
		const catalog = await this.catalogs.list(agent);
		const action = catalog.openCodeActions?.get(cmd.name);
		if (!action) return null;
		if (agent.meta.subagentOf && !(await this.opencodeSession(agent)))
			return {
				result: "unsupported",
				via,
				detail: "OpenCode did not confirm this child session.",
			};
		const session = `/api/session/${encodeURIComponent(agent.sessionId!)}`;
		const r =
			action.kind === "command"
				? await this.ports.opencode("POST", `${session}/command`, {
						name: cmd.name,
						text: cmd.args,
					})
				: await this.ports.opencode("POST", `${session}/prompt`, {
						...(agent.meta.subagentOf
							? {
									// Explicit native skill attachments expand immediately. Let the
									// child's own tool enforce its agent and session permissions.
									text: `Use the OpenCode skill tool with id ${JSON.stringify(action.id)}.${cmd.args ? `\n\n${cmd.args}` : ""}`,
								}
							: {
									text: cmd.args || `Use the ${cmd.name} skill.`,
									skills: [{ id: action.id }],
								}),
						delivery: "queue",
						resume: true,
					});
		return r.ok
			? {
					result: "ok",
					via,
					...(agent.meta.subagentOf &&
						action.kind === "skill" && {
							detail:
								"Skill request sent to the child. OpenCode checks its permissions when it loads the skill.",
						}),
				}
			: { result: "failed", via, detail: r.error };
	}

	private async acpAction(
		agent: Agent,
		request: Record<string, unknown>,
		what: "mode" | "command",
	): Promise<Omit<ControlResult, "agentId">> {
		const owner =
			agent.meta.acpChildCommands === "1" ? agent.meta.subagentOf : agent.id;
		if (!owner || !this.sessions.extensionFor(owner))
			return { result: "unsupported", via: "acp", detail: NO_EXTENSION };
		const result = await this.askExtension(agent, request);
		return { ...extensionOutcome(result, what), via: "acp" };
	}

	// ---- the pulsar extension ----

	/** Asks the session's pulsar extension; null when none answers in time. */
	askExtension(
		agent: Agent,
		request: Record<string, unknown>,
	): Promise<Record<string, unknown> | null> {
		const managedChild = agent.meta.acpChildCommands === "1";
		const child = managedChild ? agent.sessionId : null;
		const owner = managedChild ? agent.meta.subagentOf : agent.id;
		if (managedChild && !child) return Promise.resolve(null);
		const ext = owner && this.sessions.extensionFor(owner);
		if (!owner || !ext) return Promise.resolve(null);
		const requestId = randomBytes(8).toString("base64url");
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(requestId);
				resolve(null);
			}, EXTENSION_TIMEOUT_MS);
			timer.unref?.();
			this.pending.set(requestId, {
				agentId: owner,
				resolve: (r) => {
					clearTimeout(timer);
					resolve(r);
				},
			});
			ext.emit("control", {
				requestId,
				...request,
				...(child && { childSessionId: child }),
			});
		});
	}

	/** `control_result {requestId, ...}` from an extension. */
	answer(agentId: string, p: Record<string, unknown>) {
		const id = String(p.requestId ?? "");
		const waiting = this.pending.get(id);
		// Only the agent that was asked may answer.
		if (!waiting || waiting.agentId !== agentId) return { ok: false };
		this.pending.delete(id);
		waiting.resolve(p);
		return { ok: true };
	}
}

function opencodeObject(body: unknown): Record<string, unknown> | null {
	const value = (body as { data?: unknown } | null)?.data ?? body;
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function opencodeAgentOf(body: unknown): string | null {
	const b = body as { data?: { agent?: unknown }; agent?: unknown } | null;
	const a = b?.data?.agent ?? b?.agent;
	return typeof a === "string" ? a : null;
}

function extensionOutcome(
	r: Record<string, unknown> | null,
	what: "mode" | "command",
): Omit<ControlResult, "agentId"> {
	const via = "extension";
	if (!r)
		return {
			result: "failed",
			via,
			detail:
				"The pulsar extension did not answer (update pulsar in the session?).",
		};
	const result = r.result;
	const ok = ["ok", "unsupported", "busy", "blocked", "failed"] as const;
	return {
		result: ok.includes(result as (typeof ok)[number])
			? (result as (typeof ok)[number])
			: "failed",
		via,
		...(typeof r.detail === "string" ? { detail: r.detail } : {}),
		...(what === "mode" && typeof r.mode === "string" ? { mode: r.mode } : {}),
	};
}

function modeParam(params: unknown, managed: boolean): string {
	const m = (params as { mode?: unknown } | null)?.mode;
	if (
		typeof m !== "string" ||
		!(managed ? validAcpModeId(m) : /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(m))
	)
		throw new RpcError("bad_request", "mode must be a mode id");
	return m;
}

function lineParam(params: unknown): string {
	const l = (params as { line?: unknown } | null)?.line;
	if (typeof l !== "string" || !parseCommand(l))
		throw new RpcError("bad_request", "line must be one `/name args` line");
	return l;
}
