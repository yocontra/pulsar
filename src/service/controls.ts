import { randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalJson, sha256hex } from "../canonical.ts";
import { validAcpModeId } from "../harnesses/acp-controls.ts";
import { recordedAntigravitySettings } from "../harnesses/antigravity-mode.ts";
import {
	antigravityPane,
	submitAntigravityCommand,
	withAntigravityPane,
} from "../harnesses/antigravity-pane.ts";
import { readClaudeSession } from "../harnesses/claude-ident.ts";
import { codexLatestPlan, codexSessionSettings } from "../harnesses/codex.ts";
import { CODEX_THREAD_ID } from "../harnesses/codex-ident.ts";
import {
	type CodexPlan,
	CodexPlanReview,
} from "../harnesses/codex-plan-review.ts";
import {
	CodexRpcError,
	codexControlReady,
	codexRpc,
} from "../harnesses/codex-rpc.ts";
import { terminalTarget } from "../harnesses/codex-terminal.ts";
import { sessionGoal } from "../harnesses/goals.ts";
import { driverFor } from "../harnesses/index.ts";
import {
	type ApiResult,
	opencodeRequest,
	opencodeServiceRunning,
} from "../harnesses/opencode-api.ts";
import { paneOf } from "../harnesses/pane.ts";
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
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { capture, panePid, sendKeys, type TmuxResult } from "../tmux.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import { BoundedMap } from "../util.ts";
import type { Acting, VerifiedUser } from "./acting.ts";
import {
	antigravityControlEntries,
	type InvokeSkill,
	runAntigravityCommand,
} from "./antigravity-controls.ts";
import type { Principal } from "./caller.ts";
import { type CatalogPorts, Catalogs, type Listed } from "./catalog.ts";
import { claudeModels, setClaudeModel } from "./claude-models.ts";
import { codexNativeCommandNames, runCodexCommand } from "./codex-commands.ts";
import { codexModels, setCodexModel } from "./codex-models.ts";
import { guardrailDenial } from "./guardrails.ts";
import { opencodeModels, setOpencodeModel } from "./opencode-models.ts";
import { isLocalSubagentId, splitAddress } from "./pool.ts";
import {
	type RecordedSettings,
	readRecordedSettings,
} from "./recorded-mode.ts";
import type { Sessions } from "./sessions.ts";
import { defined } from "./util.ts";

export interface ControlPorts {
	pane(agent: Agent): Promise<string | null>;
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
	codexSettings: typeof codexSessionSettings;
	recordedMode(agent: Agent): Promise<string | RecordedSettings | null>;
}

export const realControlPorts: ControlPorts = {
	async pane(agent) {
		if (agent.harness === "antigravity") return antigravityPane(agent);
		const pane = await paneOf(agent);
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
	codexSettings: codexSessionSettings,
	async recordedMode(agent) {
		if (
			!agent.sessionId ||
			(agent.harness !== "claude" && agent.harness !== "codex")
		)
			return null;
		const where = await driverFor(agent.harness)?.transcript?.locate(agent);
		return where?.kind === "file"
			? readRecordedSettings(agent.harness, where.path, agent.sessionId)
			: null;
	},
};

export async function paneOwnedBy(pane: string, pid: number): Promise<boolean> {
	const root = await panePid(pane);
	if (!root) return false;
	if (pid === root) return true;
	const { driverForProcess } = await import("../harnesses/index.ts");
	const table = await processSnapshot(2000, "user");
	return ownsPane(pid, root, (p) => table.get(p), driverForProcess);
}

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

const ctrl = (
	result: ControlResult["result"],
	via: string,
	detail?: string,
	mode?: string,
): Omit<ControlResult, "agentId"> => ({
	result,
	via,
	...defined({ detail, mode }),
});

const blocked = (via: string, msg: string) => ctrl("blocked", via, msg);
const unsup = (via: string, msg: string) => ctrl("unsupported", via, msg);
const failCtrl = (via: string, msg: string, mode?: string) =>
	ctrl("failed", via, msg, mode);

const PERMISSIVE = new Set(["bypassPermissions", "auto", "dontAsk"]);
const MAX_PRESSES = 6;
const SETTLE_MS = 1500;
const POLL_MS = 100;

const NOT_IN_TMUX =
	"The agent does not run in tmux, so Pulsar cannot reach its terminal.";
const FOLDER_GUESS =
	"OpenCode has not confirmed which session is open in this folder.";
const NO_EXTENSION = "The pulsar extension is not connected in this session.";
const EXTENSION_TIMEOUT_MS = 5000;

const SCREENS: ReadonlySet<string> = new Set([
	"claude",
	"codex",
	"opencode",
	"pi",
	"omp",
	"antigravity",
]);

export interface RemoteControls {
	modes(address: string, as?: Principal): Promise<AgentModes>;
	commands(address: string, as?: Principal): Promise<CommandCatalog>;
}

export function parseCommand(
	line: string,
): { name: string; args: string } | null {
	if (typeof line !== "string" || line.length > 4000) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
	if (/[\x00-\x1f\x7f]/.test(line)) return null;
	const m = /^\/([A-Za-z0-9][A-Za-z0-9:_.-]{0,127})(?: +(.*))?$/.exec(line);
	if (!m) return null;
	return { name: m[1]!, args: (m[2] ?? "").trim() };
}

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

type ControlDeps = {
	modelChanged?: (agent: Agent, model: string) => void;
	lookup: (id: string) => Agent | undefined;
	commandChild?: (id: string) => Promise<Agent | undefined>;
	machineId?: () => string;
	sessions: Pick<Sessions, "extensionFor"> &
		Partial<Pick<Sessions, "supports">>;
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
};

type LocalModes = AgentModes & { permissionChoices?: ModeOption[] };
function isBypass(id: string, harness: string) {
	return (
		["yolo", "bypassPermissions", "bypass-permissions"].includes(id) ||
		(harness === "codex" && id === "agent-full-access")
	);
}
export class Controls {
	remote: RemoteControls | null = null;
	readonly catalogs: Catalogs;
	private readonly d: ControlDeps;
	private readonly ports: ControlPorts;
	private pending = new Map<
		string,
		{ agentId: string; resolve: (r: Record<string, unknown> | null) => void }
	>();
	private readonly codexPlans: CodexPlanAction | undefined;

	constructor(deps: ControlDeps) {
		this.d = deps;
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
					fail("bad_request", "planId must identify a Codex plan");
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
				fail("bad_request", "enabled must be a boolean");
			return this.setYolo(agent!, enabled, user);
		});
		deps.acting?.register("agents.command", async ({ agent, params, user }) => {
			const line = lineParam(params);
			const hit = this.d.checkGuardrail?.(line);
			if (hit?.action === "deny") {
				fail("forbidden", guardrailDenial(hit));
			}
			return this.run(await this.localCommand(agent!), line, user);
		});
	}

	private local(id: string): Agent {
		const agent = this.d.lookup(id);
		if (!agent || agent.status === "gone") fail("not_found", `no agent ${id}`);
		return agent;
	}

	private async localCommand(id: string) {
		if (!isLocalSubagentId(id)) return this.local(id);
		const child = await this.d.commandChild?.(id);
		if (!child) fail("not_found", `no command target ${id}`);
		return child;
	}

	async modes(agentId: string, as?: Principal): Promise<AgentModes> {
		const agent = this.d.lookup(agentId);
		if (!agent) {
			if (this.remote && agentId.includes("/"))
				return this.remote.modes(agentId, as);
			fail("not_found", `no agent ${agentId}`);
		}
		const openCode =
			agent.harness === "opencode" &&
			agent.meta.acp !== "1" &&
			!isFolderGuess(agent)
				? await this.opencodeSession(agent).catch(() => null)
				: undefined;
		const [{ permissionChoices, ...modes }, codexPlan, goal, canYolo] =
			await Promise.all([
				this.readModes(agent, openCode),
				this.codexPlans?.read(agent),
				sessionGoal(agent, openCode).catch(() => undefined),
				this.d.yolo &&
					(openCode === undefined ? this.canYolo(agent) : !!openCode),
			]);
		const yolo = modes.nativeYolo || this.d.yolo?.get(agent.id);
		const nativeSwitch =
			permissionChoices?.some((x) => isBypass(x.id, agent.harness)) ||
			(modes.canSwitch &&
				modes.modes.some((x) => isBypass(x.id, agent.harness)));

		return {
			...modes,
			...(codexPlan ? { codexPlan } : {}),
			...(goal ? { goal } : {}),
			...(yolo ? { yolo: true } : {}),
			...(canYolo || nativeSwitch ? { canYolo: true } : {}),
		};
	}

	private switching = new Set<string>();
	private previous = new BoundedMap<
		string,
		{
			mode?: string;
			permissions?: { approvalPolicy: unknown; sandboxPolicy: unknown };
		}
	>(500);

	async setYolo(
		id: string,
		enabled: boolean,
		actor: Principal,
	): Promise<YoloResult> {
		if (actor.kind === "agent") fail("forbidden", "Agents cannot toggle YOLO.");
		const fallback = this.d.yolo;
		if (!fallback) fail("unsupported", "YOLO is unavailable.");
		if (this.switching.has(id))
			fail("busy", "The session is changing permissions.");
		this.switching.add(id);
		try {
			const a = this.local(id);
			const state = await this.readModes(a);
			if (this.local(id).sessionId !== a.sessionId)
				fail("not_found", "The session changed.");
			// Turning off must clear legacy auto-approvals even if the provider is unreachable.
			if (!enabled && fallback.get(id)) fallback.set(id, false, actor);
			const native = !!state.nativeYolo;
			const done = () => {
				if (enabled && fallback.get(id)) fallback.set(id, false, actor);
				if (!enabled) this.previous.delete(id);
				return { agentId: id, yolo: enabled, approvedPending: 0 };
			};
			if (native === enabled && (!native || state.policyLive)) return done();
			const managed = a.meta.acp === "1";
			const prev = this.previous.get(id);
			if (!managed && a.harness === "codex" && a.sessionId) {
				const threadId = a.sessionId;
				const settings = this.ports.codexSettings(threadId);
				if (settings.connected && settings.permissions) {
					const policy = enabled
						? {
								approvalPolicy: "never",
								sandboxPolicy: { type: "dangerFullAccess" },
							}
						: (prev?.permissions ?? {
								approvalPolicy: "on-request",
								sandboxPolicy: {
									type: "workspaceWrite",
									writableRoots: [],
									networkAccess: false,
									excludeTmpdirEnvVar: false,
									excludeSlashTmp: false,
								},
							});
					try {
						await this.ports.codex([
							["thread/settings/update", { threadId, ...policy }],
						]);
						if (enabled)
							this.previous.set(id, { permissions: settings.permissions });
						for (let i = 0; i < 20; i++) {
							const updated = this.ports.codexSettings(threadId);
							if (updated.connected && updated.nativeYolo === enabled)
								return done();
							await this.ports.sleep(75);
						}
						fail("unavailable", "Codex did not confirm the permission change.");
					} catch (e) {
						if (!(e instanceof CodexRpcError && e.code === -32601)) throw e;
					}
				}
			}
			const permissions = state.permissionChoices;
			const separate = permissions?.some((x) => isBypass(x.id, a.harness));
			const choices = separate ? permissions! : state.modes;
			const bypass = choices.find((x) => isBypass(x.id, a.harness));
			if (
				(managed || a.harness === "claude") &&
				(separate || (state.canSwitch && state.live)) &&
				bypass
			) {
				const reset = [
					prev?.mode,
					"default",
					"agent",
					"workspace-write",
					"normal",
					"ask",
					"read-only",
				].find(
					(k) =>
						k && choices.some((m) => m.id === k) && !isBypass(k, a.harness),
				);
				const target = enabled ? bypass.id : reset;
				if (target) {
					const result = separate
						? await this.acpAction(
								a,
								{ kind: "permission.set", mode: target },
								"mode",
							)
						: await this.setMode(a, target);
					if (result.result === "ok") {
						const prior = separate ? state.permissionPolicy : state.current;
						if (enabled && prior) this.previous.set(id, { mode: prior });
						return done();
					}
					if (!["unsupported", "busy"].includes(result.result))
						fail("unavailable", result.detail ?? "Permission change failed.");
				}
			}
			if (!enabled)
				fail("unsupported", "Turn off YOLO in the session when it is idle.");
			if (!(await this.canYolo(a)))
				fail("unsupported", "No active approval connection for this session");
			return fallback.set(id, true, actor);
		} finally {
			this.switching.delete(id);
		}
	}
	async canYolo(agent: Agent): Promise<boolean> {
		if (agent.status === "gone" || isFolderGuess(agent)) return false;
		if (agent.meta.acp === "1") return !!this.d.sessions.extensionFor(agent.id);
		if (agent.harness === "codex")
			return (
				!!agent.sessionId &&
				(this.ports.codexSettings(agent.sessionId).connected ||
					!!(await terminalTarget(agent).catch(() => null)))
			);
		if (agent.harness === "opencode")
			return !!(await this.opencodeSession(agent).catch(() => null));
		if (agent.harness === "claude" || agent.harness === "antigravity") {
			if (!agent.sessionId) return false;
			try {
				if (agent.harness === "claude")
					return !!(
						await import("../harnesses/claude.ts")
					).installedApprovalHook();
				return !!(await antigravityPane(agent).catch(() => null));
			} catch {
				return false;
			}
		}
		if (agent.harness === "omp" || agent.harness === "pi") {
			const extension = this.d.sessions.extensionFor(agent.id);
			return (
				!!extension &&
				this.d.sessions.supports?.(extension, "approvals") === true
			);
		}
		return false;
	}

	private catalog(
		agent: Agent,
		commands: CommandEntry[],
		runnable: boolean,
		stale?: boolean,
		reason?: string,
		agentId = agent.id,
	): CommandCatalog {
		return {
			agentId,
			harness: agent.harness,
			commands,
			runnable,
			...defined({
				stale: stale ? true : undefined,
				reason: !runnable ? reason : undefined,
			}),
		};
	}

	private modeState(
		agent: Agent,
		modes: ModeOption[],
		current: string | null,
		live: boolean,
		canSwitch: boolean,
		reason?: string,
		note?: string,
	): AgentModes {
		return {
			agentId: agent.id,
			modes,
			current,
			live,
			canSwitch,
			...defined({ reason: !canSwitch ? reason : undefined, note }),
		};
	}

	async commands(agentId: string, as?: Principal): Promise<CommandCatalog> {
		const addr = splitAddress(agentId);
		const localAddr = addr && addr.machineId === this.d.machineId?.();
		const id = localAddr ? addr.localId : agentId;
		if (addr && !localAddr && this.remote)
			return this.remote.commands(agentId, as);
		const agent = isLocalSubagentId(id)
			? await this.d.commandChild?.(id)
			: this.d.lookup(id);
		if (!agent) fail("not_found", `no agent ${agentId}`);
		if (isFolderGuess(agent))
			return this.catalog(agent, [], false, false, FOLDER_GUESS);
		if (agent.meta.acp === "1" || agent.meta.acpChildCommands === "1") {
			const res = await this.askExtension(agent, { kind: "commands" });
			const cmds = Array.isArray(res?.commands)
				? (res.commands as CommandEntry[])
				: [];
			const run =
				res?.result === "ok" && res.runnable === true && cmds.length > 0;
			const why = res
				? String(res.detail ?? "The session has no advertised ACP commands.")
				: NO_EXTENSION;
			return this.catalog(agent, cmds, run, false, why, agentId);
		}
		if (agent.status === "gone")
			return this.catalog(agent, [], false, false, "The agent is gone.");
		const read =
			agent.harness === "claude"
				? claudeModels
				: agent.harness === "codex"
					? codexModels
					: agent.harness === "opencode"
						? opencodeModels
						: null;
		const [base, model] = await Promise.all([
			this.nativeCommands(agent),
			read?.(agent, this.ports).catch(() => null),
		]);
		if (!model) return base;
		return this.catalog(
			agent,
			[
				{ ...model, args: "<model>" },
				...base.commands.filter((c) => c.name !== "model"),
			],
			true,
			base.stale,
			undefined,
			agentId,
		);
	}
	private async nativeCommands(agent: Agent): Promise<CommandCatalog> {
		if (agent.harness === "opencode" && agent.meta.subagentOf) {
			if (!(await this.opencodeSession(agent)))
				return this.catalog(
					agent,
					[],
					false,
					false,
					"OpenCode did not confirm this child session.",
				);
			const cat = await this.catalogs.list(agent);
			if (!cat.openCodeActions?.has("status"))
				cat.commands.push({
					name: "status",
					source: "builtin",
					description: "Show this child session’s OpenCode service status",
				});
			return this.catalog(agent, cat.commands, cat.commands.length > 0);
		}
		const cat = await this.catalogs.list(agent);
		if (agent.status === "gone")
			return this.catalog(
				agent,
				cat.commands,
				false,
				false,
				"The agent is gone.",
			);
		const anyRun = (e: CommandEntry[]) => e.some((x) => !x.terminalOnly);
		if (
			(agent.harness === "claude" || agent.harness === "codex") &&
			!(await this.ports.pane(agent))
		) {
			const [skills, nativeCmds] = await Promise.all([
				nativeSkillNames(agent, cat, this.ports.codex),
				agent.harness === "codex"
					? codexNativeCommandNames(agent, this.ports)
					: Promise.resolve(new Set<string>()),
			]);
			const entries = cat.commands.map((e) => {
				if (e.skill && !e.terminalOnly && skills.has(e.name)) return e;
				if (e.source === "builtin" && nativeCmds.has(e.name)) {
					const { terminalOnly: _, dialog: __, ...runnable } = e;
					return runnable;
				}
				return { ...e, terminalOnly: true };
			});
			return this.catalog(
				agent,
				entries,
				anyRun(entries),
				cat.stale,
				NOT_IN_TMUX,
			);
		}
		if (agent.harness === "antigravity") {
			const pane = await this.ports.pane(agent);
			const entries = await antigravityControlEntries(
				agent,
				cat.commands,
				!!pane,
				this.d.hasAntigravityHook?.(agent),
			);
			return this.catalog(agent, entries, true, cat.stale);
		}
		if (agent.harness === "pi" || agent.harness === "omp") {
			const pane = !agent.meta.subagentOf && (await this.ports.pane(agent));
			const ext = this.d.sessions.extensionFor(agent.id);
			const entries = cat.commands.map((e) => {
				if (pane)
					return e.skill && e.terminalOnly && e.source !== "builtin"
						? { ...e, terminalOnly: false }
						: e;
				if (
					ext &&
					e.source !== "builtin" &&
					(agent.harness === "pi" || e.skill || e.argumentChoices?.length)
				)
					return e;
				if (
					ext &&
					e.source === "builtin" &&
					cat.extensionBuiltins?.has(e.name)
				) {
					const { terminalOnly: _, dialog: __, ...runnable } = e;
					return runnable;
				}
				return { ...e, terminalOnly: true };
			});
			const why =
				ext && !cat.extensionCatalogAvailable
					? "The connected extension did not provide this session’s commands or skills."
					: NOT_IN_TMUX;
			return this.catalog(agent, entries, anyRun(entries), cat.stale, why);
		}
		if (
			agent.harness === "opencode" &&
			agent.sessionId &&
			!(await this.ports.pane(agent))
		) {
			const acts = cat.openCodeActions;
			const hasStatus =
				!acts?.has("status") && !!(await this.opencodeSession(agent));
			const entries = cat.commands.map((e) => {
				if (acts?.has(e.name)) return e;
				if (hasStatus && e.name === "status" && e.source === "builtin")
					return {
						name: e.name,
						source: e.source,
						description: "Show the session’s OpenCode service status",
					};
				return { ...e, terminalOnly: true };
			});
			return this.catalog(
				agent,
				entries,
				anyRun(entries),
				cat.stale,
				NOT_IN_TMUX,
			);
		}
		const how = await this.commandPath(agent);
		return this.catalog(
			agent,
			cat.commands,
			how.ok,
			cat.stale,
			how.ok ? undefined : how.reason,
		);
	}

	private async commandPath(
		agent: Agent,
	): Promise<{ ok: true } | { ok: false; reason: string }> {
		if (agent.status === "gone")
			return { ok: false, reason: "The agent is gone." };
		if (
			(agent.harness === "antigravity" || agent.harness === "opencode") &&
			agent.sessionId
		)
			return { ok: true };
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

	private async readModes(
		agent: Agent,
		openCode?: Record<string, unknown> | null,
	): Promise<LocalModes> {
		if (isFolderGuess(agent))
			return this.modeState(agent, [], null, false, false, FOLDER_GUESS);
		if (agent.meta.acp === "1") {
			const r = await this.askExtension(agent, { kind: "mode.get" });
			const modes = Array.isArray(r?.modes) ? (r.modes as ModeOption[]) : [];
			const cur = validAcpModeId(r?.mode) ? r.mode : null;
			const ok = r?.result === "ok";
			const why = String(
				r?.detail ??
					(r ? "The session has no advertised ACP modes." : NO_EXTENSION),
			);
			const state: LocalModes = this.modeState(
				agent,
				modes,
				cur,
				cur !== null && ok,
				ok && r.canSwitch === true && modes.length > 0,
				why,
			);
			if (
				ok &&
				validAcpModeId(r.collaborationMode) &&
				r.collaborationMode !== cur
			)
				state.collaborationMode = r.collaborationMode;
			if (ok && Array.isArray(r.permissionChoices))
				state.permissionChoices = r.permissionChoices.filter((x) =>
					validAcpModeId(x?.id),
				);
			const reported =
				ok && validAcpModeId(r.permissionPolicy) ? r.permissionPolicy : null;
			const policy = reported ?? cur;
			const bypass = policy !== null && isBypass(policy, agent.harness);
			if (
				ok &&
				policy &&
				(reported ||
					bypass ||
					(agent.harness === "codex" &&
						["agent", "workspace-write", "read-only"].includes(policy)) ||
					agent.harness === "claude" ||
					agent.harness === "kimi")
			) {
				state.permissionPolicy = policy;
				state.nativeYolo = bypass;
				state.policyLive = true;
			}
			return state;
		}
		const modes = MODES[agent.harness] ?? [];
		if (modes.length === 0)
			return this.modeState(
				agent,
				modes,
				null,
				false,
				false,
				"This harness has no modes Pulsar can switch.",
			);

		if (agent.harness === "omp") {
			if (!this.d.sessions.extensionFor(agent.id))
				return this.modeState(agent, modes, null, false, false, NO_EXTENSION);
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
			const rep = r?.result === "ok" && mode !== null;
			const can = rep && r.canSwitch !== false && agent.status !== "busy";
			const why = String(
				r?.detail ??
					(rep && agent.status === "busy"
						? "Switch modes when the session is idle."
						: "The connected extension did not report this session’s mode."),
			);
			const state = this.modeState(agent, choices, mode, rep, can, why);
			if (validAcpModeId(r?.permissionPolicy)) {
				state.permissionPolicy = r.permissionPolicy;
				state.nativeYolo = r.permissionPolicy === "yolo";
				state.policyLive = true;
			}
			return state;
		}
		const pane = await this.ports.pane(agent);
		const s = pane ? await this.screen(pane, agent.harness) : null;
		if (agent.harness === "antigravity") {
			const recorded = await recordedAntigravitySettings(agent, {
				allowSubagent: true,
			}).catch(() => null);
			const cur = s?.mode ?? recorded?.mode ?? null;
			const can =
				!!s?.recognized &&
				!!s.mode &&
				!s.busy &&
				agent.status !== "busy" &&
				s.input === "empty";
			const opts =
				cur === "auto" ? [...modes, { id: "auto", label: "Auto" }] : modes;
			const state = this.modeState(
				agent,
				opts,
				cur,
				!!s?.mode,
				can,
				pane
					? "Switch modes at an idle, empty Antigravity prompt."
					: NOT_IN_TMUX,
			);
			if (recorded?.nativeYolo) {
				state.nativeYolo = true;
				state.permissionPolicy = "Skip permissions";
				state.policyLive = false;
			}
			return state;
		}
		const busyCodex = agent.harness === "codex" && agent.status === "busy";
		const settings =
			agent.harness === "codex" && agent.sessionId
				? this.ports.codexSettings(agent.sessionId)
				: null;
		const withPanePolicy = (state: AgentModes) => {
			if (
				agent.harness === "opencode" &&
				s?.nativeYolo &&
				s.mode === state.current &&
				!agent.meta.subagentOf
			) {
				state.nativeYolo = true;
				state.permissionPolicy = "Auto";
				state.policyLive = true;
			}
			return state;
		};
		if (agent.harness === "opencode" && agent.sessionId) {
			const cur = opencodeAgentOf(openCode);
			if (cur)
				return withPanePolicy(
					this.modeState(
						agent,
						modes,
						cur,
						true,
						!pane || (!!s?.mode && s.input === "empty"),
						"Switch modes at an empty prompt.",
						"Switching may not update the terminal view.",
					),
				);
		}
		const hookMode =
			agent.harness === "claude" && agent.status === "busy"
				? agent.meta.claudeTurnMode
				: null;
		const liveMode =
			(settings?.connected && settings.mode) || s?.mode || hookMode || null;
		const logged =
			!liveMode || (settings && (!settings.connected || !settings.policy))
				? await this.ports.recordedMode(agent).catch(() => null)
				: null;
		const saved: RecordedSettings | null =
			typeof logged === "string" ? { mode: logged } : logged;
		const current = liveMode ?? saved?.mode ?? null;
		const api =
			!!settings?.connected ||
			(!pane &&
				agent.harness === "codex" &&
				!!agent.sessionId &&
				(await this.ports.codexReady()));
		const why =
			s?.input === "draft"
				? "Someone has unsent text in the agent's terminal."
				: busyCodex
					? "Codex runs a turn; switch when it is idle."
					: api || s?.mode
						? undefined
						: pane
							? "The terminal does not show a confirmed mode."
							: NOT_IN_TMUX;
		const state = this.modeState(agent, modes, current, !!liveMode, !why, why);
		if (agent.harness === "claude" && current) {
			state.nativeYolo = current === "bypassPermissions";
			state.policyLive = !!liveMode;
		} else if (settings) {
			const live = settings.connected && !!settings.policy;
			const policy = live ? settings.policy : saved?.permissionPolicy;
			if (policy) {
				state.permissionPolicy = policy;
				state.policyLive = live;
				const nativeYolo = live ? settings.nativeYolo : saved?.nativeYolo;
				if (nativeYolo !== undefined) state.nativeYolo = nativeYolo;
			}
		}
		return withPanePolicy(state);
	}

	async setMode(agent: Agent, target: string): Promise<ControlResult> {
		return { agentId: agent.id, ...(await this.setModeInner(agent, target)) };
	}

	private async setModeInner(
		agent: Agent,
		target: string,
	): Promise<Omit<ControlResult, "agentId">> {
		if (isFolderGuess(agent)) return unsup("opencode", FOLDER_GUESS);
		if (agent.meta.acp === "1")
			return this.acpAction(agent, { kind: "mode.set", mode: target }, "mode");
		const modes = MODES[agent.harness] ?? [];
		if (agent.harness === "antigravity" && target === "auto") {
			const pane = await this.ports.pane(agent);
			if (pane && (await this.screen(pane, agent.harness))?.mode === "auto")
				return ctrl("ok", "tmux", undefined, "auto");
		}
		if (
			!(agent.harness === "omp" && target === "vibe") &&
			!modes.some((m) => m.id === target)
		) {
			const msg = modes.length
				? `${agent.harness} has no mode ${target}`
				: "This harness has no modes Pulsar can switch.";
			return unsup(agent.harness, msg);
		}
		if (agent.harness === "omp") {
			if (!this.d.sessions.extensionFor(agent.id))
				return unsup("extension", NO_EXTENSION);
			if (agent.status === "busy")
				return ctrl(
					"busy",
					"extension",
					"Switch modes when the session is idle.",
				);
			const r = await this.askExtension(agent, {
				kind: target === "vibe" ? "mode.vibe.set" : "mode.set",
				mode: target,
			});
			return extensionOutcome(r, "mode");
		}
		if (agent.harness === "codex") {
			if (agent.status === "busy")
				return ctrl(
					"busy",
					"codex",
					"Codex runs a turn; switch when it is idle.",
				);
			if (
				agent.sessionId &&
				(this.ports.codexSettings(agent.sessionId).connected ||
					(!(await this.ports.pane(agent)) && (await this.ports.codexReady())))
			)
				return this.codexSet(agent, target);
		}
		if (
			agent.harness === "opencode" &&
			agent.sessionId &&
			!(await this.ports.pane(agent))
		)
			return this.opencodeSet(agent, target);
		const pane = await this.ports.pane(agent);
		if (!pane || !SCREENS.has(agent.harness)) return unsup("tmux", NOT_IN_TMUX);
		return agent.harness === "antigravity"
			? withAntigravityPane(agent.id, () => this.cycle(agent, pane, target))
			: this.inTerminal(agent, () => this.cycle(agent, pane, target));
	}

	/**
	 * Each operation reads the prompt, sends keys, then reads it again. A second
	 * one in the same terminal would join its text or keys to the first.
	 */
	private readonly inUse = new Set<string>();
	private async inTerminal(
		agent: Agent,
		operation: () => Promise<Omit<ControlResult, "agentId">>,
	): Promise<Omit<ControlResult, "agentId">> {
		if (this.inUse.has(agent.id))
			return ctrl("busy", "tmux", "Wait for the current operation to finish.");
		this.inUse.add(agent.id);
		try {
			return await operation();
		} finally {
			this.inUse.delete(agent.id);
		}
	}

	private async cycle(
		agent: Agent,
		pane: string,
		target: string,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "tmux";
		const first = await this.screen(pane, agent.harness);
		if (!first?.recognized || !first.mode)
			return blocked(
				via,
				"The terminal shows a dialog or menu, not the prompt.",
			);
		if (
			agent.harness === "antigravity" &&
			(first.busy || agent.status === "busy")
		)
			return ctrl("busy", via, "Switch modes when the session is idle.");
		if (first.mode === target) return ctrl("ok", via, undefined, target);
		if (first.input === "draft")
			return ctrl(
				"busy",
				via,
				"Someone has unsent text in the agent's terminal.",
			);
		if (
			agent.harness === "claude" &&
			agent.status === "busy" &&
			(PERMISSIVE.has(target) ||
				!MODES.claude!.some((m) => m.id === first.mode) ||
				claudePath(first.mode, target).some((m) => PERMISSIVE.has(m)))
		)
			return ctrl(
				"busy",
				via,
				`Switching to ${target} now would pass through or land in a mode that runs tools without asking; switch when the agent is idle.`,
			);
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
					return blocked(via, "The Antigravity session or prompt changed.");
			}
			const sent = await this.ports.keys(
				pane,
				["BTab"],
				agent.harness === "antigravity" ? (agent.pid ?? undefined) : undefined,
			);
			if (!sent.ok) return failCtrl(via, sent.error);
			const now = await this.until(pane, agent.harness, (s) => s.mode !== mode);
			if (!now?.recognized || !now.mode)
				return blocked(
					via,
					`The terminal stopped showing the prompt (last seen in ${mode}).`,
				);
			if (now.mode === mode)
				return ctrl(
					"failed",
					via,
					"The mode did not change after Shift+Tab.",
					mode,
				);
			mode = now.mode;
			if (mode === target) return ctrl("ok", via, undefined, mode);
			if (mode === first.mode)
				return ctrl(
					"unsupported",
					via,
					`${target} is not available in this session.`,
					mode,
				);
		}
		return failCtrl(via, `Did not reach ${target}.`, mode);
	}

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
				return ctrl(
					"failed",
					via,
					"Codex did not say which model the thread uses.",
				);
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
			return ctrl("failed", via, (e as Error).message);
		}
		const pane = await this.ports.pane(agent);
		if (pane) {
			const s = await this.until(pane, "codex", (x) => x.mode === target);
			if (
				s?.recognized &&
				s.mode &&
				s.mode !== target &&
				this.ports.codexSettings(agent.sessionId!).mode !== target
			)
				return ctrl(
					"failed",
					via,
					"The terminal still shows the old mode.",
					s.mode ?? undefined,
				);
		}
		return ctrl("ok", via, undefined, target);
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
		if (!r.ok) return ctrl("failed", via, r.error);
		const back = await this.ports.opencode("GET", path);
		const mode = back.ok ? opencodeAgentOf(back.body) : null;
		return mode === target
			? ctrl("ok", via, "Switching may not update the terminal view.", mode)
			: ctrl(
					"failed",
					via,
					"OpenCode did not take the new agent.",
					mode ?? undefined,
				);
	}

	async run(
		agent: Agent,
		line: string,
		user?: VerifiedUser,
	): Promise<ControlResult> {
		return { agentId: agent.id, ...(await this.runInner(agent, line, user)) };
	}

	private async changeModel(
		agent: Agent,
		value: string,
	): Promise<Omit<ControlResult, "agentId">> {
		if (agent.status === "gone")
			return unsup("pulsar", "This conversation has ended.");
		if (
			(agent.status === "busy" && !agent.meta.subagentOf) ||
			this.switching.has(agent.id)
		)
			return ctrl(
				"busy",
				"pulsar",
				"Wait for the current operation to finish.",
			);
		this.switching.add(agent.id);
		try {
			let result: Omit<ControlResult, "agentId">;
			const line = `/model ${value}`;
			const managed =
				agent.meta.acp === "1" || agent.meta.acpChildCommands === "1";
			if (managed) {
				const entry = await this.askExtension(agent, { kind: "commands" });
				const commands = entry?.commands;
				if (
					entry?.result !== "ok" ||
					entry.runnable !== true ||
					!Array.isArray(commands) ||
					!commands.some(
						(c: CommandEntry) =>
							c.name === "model" &&
							c.source === "agent" &&
							!c.terminalOnly &&
							c.argumentChoices?.some((o) => o.value === value),
					)
				)
					return unsup("acp", "This session does not offer that model.");
				result = await this.acpAction(
					agent,
					{ kind: "command", line },
					"command",
				);
			} else
				switch (agent.harness) {
					case "pi":
					case "omp":
						result = extensionOutcome(
							await this.askExtension(agent, { kind: "setting", line }),
							"command",
						);
						break;
					case "claude":
						result = await this.inTerminal(agent, () =>
							setClaudeModel(agent, value, this.ports, (pane) =>
								this.typeLine(agent, pane, "/model"),
							),
						);
						break;
					case "codex":
						result = await setCodexModel(agent, value, this.ports);
						break;
					case "opencode":
						result = await setOpencodeModel(agent, value, this.ports);
						break;
					case "antigravity":
						return unsup(
							"antigravity",
							"Antigravity saves /model as your default. Start a new session with agy --model <name> for a session-only choice.",
						);
					default:
						return unsup(
							"pulsar",
							"This session does not support model selection.",
						);
				}
			if (result.result === "ok") {
				const model =
					!managed && ["pi", "omp", "opencode"].includes(agent.harness)
						? value.slice(value.indexOf("/") + 1)
						: !managed && agent.harness === "codex"
							? value.split(" --effort ")[0]!
							: value;
				this.d.modelChanged?.(agent, model);
			}
			return result;
		} catch {
			return failCtrl("pulsar", "Could not verify the model with the session.");
		} finally {
			this.switching.delete(agent.id);
		}
	}

	private async runInner(
		agent: Agent,
		line: string,
		user?: VerifiedUser,
	): Promise<Omit<ControlResult, "agentId">> {
		const cmd = parseCommand(line);
		if (!cmd)
			return failCtrl(
				"pulsar",
				"A command is one line: / and a name, then its arguments.",
			);
		if (isFolderGuess(agent)) return unsup("opencode", FOLDER_GUESS);
		if (cmd.name === "model" && cmd.args)
			return this.changeModel(agent, cmd.args);
		if (agent.meta.acp === "1" || agent.meta.acpChildCommands === "1")
			return this.acpAction(agent, { kind: "command", line }, "command");
		if (agent.harness === "antigravity" && agent.sessionId) {
			const { commands } = await this.catalogs.list(agent);
			if (
				commands.some((c) => c.name === cmd.name && c.terminalOnly) &&
				(await this.ports.pane(agent))
			) {
				const r = await submitAntigravityCommand(agent, line);
				return ctrl(
					r.ok ? "ok" : r.uncertain ? "failed" : "blocked",
					r.via,
					r.detail,
				);
			}
			return runAntigravityCommand(
				agent,
				cmd,
				this.catalogs,
				this.d.invokeSkill,
				user,
				this.d.hasAntigravityHook,
			);
		}
		if (agent.harness === "pi" || agent.harness === "omp") {
			const pane = !agent.meta.subagentOf && (await this.ports.pane(agent));
			const hasExt = Boolean(this.d.sessions.extensionFor(agent.id));
			const cat = hasExt ? await this.catalogs.list(agent) : null;
			const entry = cat?.commands.find((c) => c.name === cmd.name);
			if (
				!pane &&
				hasExt &&
				entry?.source === "builtin" &&
				cat?.extensionBuiltins?.has(cmd.name)
			) {
				if (
					!agent.meta.subagentOf &&
					agent.status === "busy" &&
					!isReadOnlyExtensionBuiltin(cmd.name, cmd.args)
				)
					return ctrl(
						"busy",
						"pulsar",
						"Send the command when the session is idle.",
					);
				return extensionOutcome(
					await this.askExtension(agent, { kind: "builtin", line }),
					"command",
				);
			}
			if (!agent.meta.subagentOf && agent.status === "busy")
				return ctrl(
					"busy",
					"pulsar",
					"Send the command when the session is idle.",
				);
			if (hasExt) {
				if (entry?.source === "agent" && entry.argumentChoices?.length) {
					if (pane && !cmd.args) return this.type(agent, pane, line);
					return extensionOutcome(
						await this.askExtension(agent, { kind: "setting", line }),
						"command",
					);
				}
				if (
					entry &&
					entry.source !== "builtin" &&
					(agent.harness === "pi" ||
						(!pane && entry.skill && !entry.terminalOnly))
				)
					return extensionOutcome(
						await this.askExtension(agent, { kind: "command", line }),
						"command",
					);
			}
			if (agent.meta.subagentOf)
				return unsup(
					"extension",
					"The child session does not offer this command.",
				);
			return pane ? this.type(agent, pane, line) : unsup("tmux", NOT_IN_TMUX);
		}
		if (agent.harness === "opencode" && agent.sessionId) {
			const api = await this.opencodeCommand(agent, cmd);
			if (api) return api;
			if (agent.meta.subagentOf)
				return cmd.name === "status" && !cmd.args
					? this.opencodeStatus(agent)
					: unsup(
							"opencode-api",
							"OpenCode does not offer this child command.",
						);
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
			return this.opencodeStatus(agent);
		if (!pane && (agent.harness === "claude" || agent.harness === "codex")) {
			if (agent.harness === "codex") {
				const native = await runCodexCommand(agent, cmd, this.ports, () =>
					this.codexSet(agent, "plan"),
				);
				if (native) return native;
			}
			const listed = await this.catalogs.list(agent, true);
			const entry = listed.commands.find((c) => c.name === cmd.name);
			if (entry?.skill && !entry.terminalOnly)
				return invokeNativeSkill(
					agent,
					entry,
					cmd.args,
					listed,
					this.ports.codex,
					this.d.invokeSkill,
					user,
				);
			return unsup("tmux", NOT_IN_TMUX);
		}
		let typed = line;
		if (agent.harness === "codex") {
			const entry = (await this.catalogs.list(agent)).commands.find(
				(c) => c.name === cmd.name,
			);
			if (entry?.skill) typed = `$${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}`;
		}
		if (!pane) {
			const how = await this.commandPath(agent);
			return unsup("tmux", how.ok ? NOT_IN_TMUX : how.reason);
		}
		return this.type(agent, pane, typed);
	}

	private type(agent: Agent, pane: string, line: string) {
		return this.inTerminal(agent, () => this.typeLine(agent, pane, line));
	}

	private async typeLine(
		agent: Agent,
		pane: string,
		line: string,
	): Promise<Omit<ControlResult, "agentId">> {
		const via = "tmux";
		const s = await this.screen(pane, agent.harness);
		if (!s?.recognized)
			return blocked(
				via,
				"The terminal shows a dialog or menu, not the prompt.",
			);
		if (s.busy)
			return ctrl("busy", via, "Send the command when the session is idle.");
		if (s.input !== "empty")
			return ctrl(
				"busy",
				via,
				"Someone has unsent text in the agent's terminal.",
			);
		const sent = await this.ports.text(pane, line);
		if (!sent.ok) return failCtrl(via, sent.error);
		const flat = (t: string) => stripAnsi(t).replace(/\s+/g, "");
		const want = flat(line).slice(0, 80);
		let shown: Screen | null = null;
		for (let waited = 0; waited <= SETTLE_MS; waited += POLL_MS) {
			await this.ports.sleep(POLL_MS);
			const text = await this.ports.capture(pane);
			shown =
				text === null ? null : readScreen(agent.harness as ScreenHarness, text);
			if (!shown?.recognized) break;
			if (
				line === "/model" &&
				agent.harness === "claude" &&
				shown.input === "draft" &&
				text !== null
			) {
				const prompt = stripAnsi(text)
					.split("\n")
					.findLast((l) => l.startsWith("❯"));
				if (
					prompt?.slice(1).trim() !== line ||
					(await this.ports.pane(agent)) !== pane
				)
					return blocked(
						via,
						"The Claude Code prompt changed. Check the terminal.",
					);
				break;
			}
			if (shown.input === "draft" && text !== null && flat(text).includes(want))
				break;
			shown = null;
		}
		if (!shown?.recognized || shown.input !== "draft") {
			await this.ports.keys(pane, Array(line.length).fill("BSpace"));
			return failCtrl(
				via,
				"The typed command did not show in the terminal; Enter was not pressed and the text was taken back.",
			);
		}
		const enter = await this.ports.keys(pane, ["Enter"]);
		return enter.ok ? ctrl("ok", via) : failCtrl(via, enter.error);
	}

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
			return ctrl("unsupported", via, "OpenCode did not confirm this session.");
		const active = await this.ports.opencode("GET", "/api/session/active");
		const sessions = active.ok ? opencodeObject(active.body) : null;
		if (!sessions)
			return ctrl("failed", via, "OpenCode did not report active sessions.");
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
		return ctrl("ok", via, detail);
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
			return ctrl(
				"unsupported",
				via,
				"OpenCode did not confirm this child session.",
			);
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
			? ctrl(
					"ok",
					via,
					agent.meta.subagentOf && action.kind === "skill"
						? "Skill request sent to the child. OpenCode checks its permissions when it loads the skill."
						: undefined,
				)
			: ctrl("failed", via, r.error);
	}

	private async acpAction(
		agent: Agent,
		request: Record<string, unknown>,
		what: "mode" | "command",
	): Promise<Omit<ControlResult, "agentId">> {
		const owner =
			agent.meta.acpChildCommands === "1" ? agent.meta.subagentOf : agent.id;
		if (!owner || !this.d.sessions.extensionFor(owner))
			return ctrl("unsupported", "acp", NO_EXTENSION);
		const result = await this.askExtension(agent, request);
		return { ...extensionOutcome(result, what), via: "acp" };
	}

	askExtension(
		agent: Agent,
		request: Record<string, unknown>,
	): Promise<Record<string, unknown> | null> {
		const managedChild = agent.meta.acpChildCommands === "1";
		const child = managedChild ? agent.sessionId : null;
		const owner = managedChild ? agent.meta.subagentOf : agent.id;
		if (managedChild && !child) return Promise.resolve(null);
		const ext = owner && this.d.sessions.extensionFor(owner);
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
				...defined({ childSessionId: child || undefined }),
			});
		});
	}

	answer(agentId: string, p: Record<string, unknown>) {
		const id = String(p.requestId ?? "");
		const waiting = this.pending.get(id);
		if (!waiting || waiting.agentId !== agentId) return { ok: false };
		this.pending.delete(id);
		waiting.resolve(p);
		return { ok: true };
	}
}

function isReadOnlyExtensionBuiltin(name: string, args: string): boolean {
	const a = args.trim().toLowerCase();
	if (name === "context" || name === "session" || name === "tools") return true;
	if (name === "jobs") return !a.startsWith("kill");
	if (name === "goal" || name === "loop") return !a || a === "status";
	return false;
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
	if (!r)
		return ctrl(
			"failed",
			"extension",
			"The pulsar extension did not answer (update pulsar in the session?).",
		);
	const ok = ["ok", "unsupported", "busy", "blocked", "failed"] as const;
	const result = ok.includes(r.result as (typeof ok)[number])
		? (r.result as (typeof ok)[number])
		: "failed";
	return ctrl(
		result,
		"extension",
		typeof r.detail === "string" ? r.detail : undefined,
		what === "mode" && typeof r.mode === "string" ? r.mode : undefined,
	);
}

function modeParam(params: unknown, managed: boolean): string {
	const m = (params as { mode?: unknown } | null)?.mode;
	if (
		typeof m !== "string" ||
		!(managed ? validAcpModeId(m) : /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(m))
	)
		fail("bad_request", "mode must be a mode id");
	return m;
}

function lineParam(params: unknown): string {
	const l = (params as { line?: unknown } | null)?.line;
	if (typeof l !== "string" || !parseCommand(l))
		fail("bad_request", "line must be one `/name args` line");
	return l;
}

const IMPLEMENT_PLAN = "Implement the latest proposed plan in this thread.";
type CodexRpc = ControlPorts["codex"];
type CodexTurn = {
	id?: string;
	status?: string;
	items?: Array<{ type?: string; clientId?: string }>;
};
type CodexThread = {
	id?: string;
	parentThreadId?: string | null;
	canAcceptDirectInput?: boolean;
	status?: { type?: string };
	model?: string | null;
	reasoningEffort?: string | null;
};

class CodexPlanAction {
	private readonly ports: {
		readPlan(threadId: string): Promise<CodexPlan | null>;
		codexReady(): Promise<boolean>;
		codex: CodexRpc;
	};
	private readonly store: Pick<Store, "metaGet" | "metaSetOnce" | "metaDelete">;
	private readonly native: Pick<CodexPlanReview, "pending">;

	constructor(
		ports: {
			readPlan(threadId: string): Promise<CodexPlan | null>;
			codexReady(): Promise<boolean>;
			codex: CodexRpc;
		},
		store: Pick<Store, "metaGet" | "metaSetOnce" | "metaDelete">,
	) {
		this.ports = ports;
		this.store = store;
		this.native = new CodexPlanReview(ports.readPlan);
	}

	async read(agent: Agent) {
		return (await this.current(agent).catch(() => null))?.display;
	}

	async implement(agent: Agent, planId: string): Promise<ControlResult> {
		const done = (
			r: ControlResult["result"],
			detail?: string,
		): ControlResult => ({
			agentId: agent.id,
			...ctrl(r, "codex-app-server", detail),
		});
		const cur = await this.current(agent).catch(() => null);
		if (!cur || cur.display.id !== planId)
			return done(
				"blocked",
				"This plan is no longer available for implementation.",
			);
		const latest = await this.ports.readPlan(cur.threadId).catch(() => null);
		if (!latest || planDigest(cur.threadId, latest) !== planId)
			return done("blocked", "The Codex plan changed. Review its latest plan.");
		const claim = `codex.plan-launch.${planId}`;
		const clientId = randomUUID();
		if (!this.store.metaSetOnce(claim, clientId))
			return done(
				"blocked",
				"A request to implement this plan is already in progress.",
			);
		try {
			const [res] = (await this.ports.codex([
				[
					"turn/start",
					{
						threadId: cur.threadId,
						clientUserMessageId: clientId,
						summary: "auto",
						input: [{ type: "text", text: IMPLEMENT_PLAN, text_elements: [] }],
						collaborationMode: {
							mode: "default",
							settings: {
								model: cur.model,
								reasoning_effort: cur.reasoningEffort,
								developer_instructions: null,
							},
						},
					},
				],
			])) as [{ turn?: CodexTurn } | undefined];
			const turn = res?.turn;
			if (
				turn?.id &&
				turn.id !== cur.plan.turnId &&
				turn.status === "inProgress" &&
				(await this.confirm(cur.threadId, turn.id, clientId))
			)
				return done("ok");
		} catch (e) {
			if (e instanceof CodexRpcError && [-32601, -32602].includes(e.code)) {
				this.store.metaDelete(claim);
				return done("failed", e.message);
			}
		}
		return done(
			"failed",
			"Codex did not confirm a new implementation turn. Check the thread before submitting again.",
		);
	}

	private async current(agent: Agent) {
		const threadId = agent.sessionId;
		if (
			agent.harness !== "codex" ||
			!threadId ||
			agent.status === "gone" ||
			agent.status === "busy" ||
			agent.meta.acp === "1" ||
			agent.meta.subagentOf ||
			isFolderGuess(agent)
		)
			return null;
		const plan = await this.ports.readPlan(threadId);
		if (!plan || plan.text.length > 200_000) return null;
		const id = planDigest(threadId, plan);
		if (
			this.store.metaGet(`codex.plan-launch.${id}`) ||
			!(await this.ports.codexReady()) ||
			(await this.native.pending(agent, plan))
		)
			return null;
		const [read, turns] = (await this.ports.codex([
			["thread/read", { threadId, includeTurns: false }],
			["thread/turns/list", { threadId, limit: 1 }],
		])) as [
			{ thread?: CodexThread } | undefined,
			{ data?: CodexTurn[] } | undefined,
		];
		const t = read?.thread;
		const latest = turns?.data?.[0];
		if (
			t?.id !== threadId ||
			t.status?.type !== "idle" ||
			t.parentThreadId ||
			t.canAcceptDirectInput !== true ||
			latest?.id !== plan.turnId ||
			latest.status !== "completed" ||
			typeof t.model !== "string" ||
			!t.model ||
			(t.reasoningEffort !== null && typeof t.reasoningEffort !== "string")
		)
			return null;
		return {
			threadId,
			plan,
			display: { id, text: plan.text },
			model: t.model,
			reasoningEffort: t.reasoningEffort,
		};
	}

	private async confirm(threadId: string, turnId: string, clientId: string) {
		for (const pause of [0, 40, 80, 160, 320, 500]) {
			if (pause) await delay(pause);
			const [res] = (await this.ports.codex([
				["thread/turns/list", { threadId, limit: 1, itemsView: "full" }],
			])) as [{ data?: CodexTurn[] } | undefined];
			const latest = res?.data?.[0];
			if (latest?.id === turnId) {
				const first = latest.items?.find((item) => item.type === "userMessage");
				if (first) return first.clientId === clientId;
			}
		}
		return false;
	}
}

const planDigest = (threadId: string, plan: CodexPlan) =>
	sha256hex(canonicalJson([threadId, plan.turnId, plan.itemId, plan.text]));

const obj = (v: unknown) => (v ?? {}) as Record<string, unknown>;

const exactSkillRoot = (a: Agent) =>
	!!a.sessionId &&
	a.id === `${a.harness}:${a.sessionId}` &&
	a.status !== "gone" &&
	!a.meta.subagentOf &&
	a.meta.acp !== "1";

async function codexSkillTarget(
	agent: Agent,
	rpc: CodexRpc,
	forceReload: boolean,
) {
	if (
		!exactSkillRoot(agent) ||
		!CODEX_THREAD_ID.test(agent.sessionId!) ||
		!agent.cwd
	)
		return null;
	const [record, list] = await rpc([
		["thread/read", { threadId: agent.sessionId, includeTurns: false }],
		["skills/list", { cwds: [agent.cwd], forceReload }],
	]).catch(() => []);
	const thread = obj(obj(record).thread);
	const status = obj(thread.status).type;
	if (
		thread.id !== agent.sessionId ||
		thread.parentThreadId ||
		thread.cwd !== agent.cwd ||
		(status !== "idle" && status !== "active")
	)
		return null;
	const rows = obj(list).data;
	const match = Array.isArray(rows)
		? rows.find((r) => r?.cwd === agent.cwd)
		: null;
	if (!Array.isArray(match?.skills)) return null;
	const skills = new Map<string, { name: string; path: string }>();
	const ambiguous = new Set<string>();
	for (const v of match.skills) {
		if (
			v?.enabled !== true ||
			typeof v.name !== "string" ||
			typeof v.path !== "string" ||
			!isAbsolute(v.path)
		)
			continue;
		const prev = skills.get(v.name);
		if (prev && normalize(prev.path) !== normalize(v.path))
			ambiguous.add(v.name);
		else skills.set(v.name, { name: v.name, path: v.path });
	}
	for (const key of ambiguous) skills.delete(key);
	return { skills, status };
}

async function nativeSkillNames(agent: Agent, listed: Listed, rpc: CodexRpc) {
	if (agent.harness === "codex")
		return new Set((await codexSkillTarget(agent, rpc, false))?.skills.keys());
	if (!exactSkillRoot(agent) || !agent.pid) return new Set<string>();
	const s = await readClaudeSession(agent.pid);
	if (
		s?.pid !== agent.pid ||
		s.sessionId !== agent.sessionId ||
		!s.messagingSocketPath
	)
		return new Set<string>();
	return new Set(
		listed.commands
			.filter((c) => c.skill && !listed.claudeUserOnly?.has(c.name))
			.map((c) => c.name),
	);
}

async function invokeNativeSkill(
	agent: Agent,
	entry: CommandEntry,
	args: string,
	listed: Listed,
	rpc: CodexRpc,
	invoke: InvokeSkill | undefined,
	user?: VerifiedUser,
): Promise<Omit<ControlResult, "agentId">> {
	const via = agent.harness === "codex" ? "codex-app-server" : "inbox";
	if (!user?.verified || !entry.skill)
		return ctrl(
			"blocked",
			via,
			"Prove Human to invoke a skill in this session.",
		);
	if (agent.harness === "claude") {
		if (
			!invoke ||
			!(await nativeSkillNames(agent, listed, rpc)).has(entry.name)
		)
			return ctrl(
				"unsupported",
				via,
				"This Claude session cannot receive this skill request.",
			);
		return invoke(
			agent,
			`Use the Skill tool to invoke the installed ${JSON.stringify(entry.name)} skill${args ? ` with arguments ${JSON.stringify(args)}` : ""}. If the tool or skill is unavailable or denied, report that.`,
			user,
		);
	}
	const target = await codexSkillTarget(agent, rpc, true);
	const skill = target?.skills.get(entry.name);
	if (!skill || !target)
		return ctrl(
			"unsupported",
			via,
			"Codex did not confirm this enabled skill for the loaded thread.",
		);
	try {
		const [res] = await rpc([
			[
				"thread/queue/add",
				{
					threadId: agent.sessionId,
					input: [
						{
							type: "text",
							text: `$${skill.name}${args ? ` ${args}` : ""}`,
							text_elements: [],
						},
						{ type: "skill", ...skill },
					],
					clientUserMessageId: randomUUID(),
				},
			],
		]);
		const receipt = obj(obj(res).queuedSubmission).id;
		if (typeof receipt === "string" && receipt)
			return ctrl(
				"ok",
				via,
				"Codex accepted the skill for this conversation’s next turn.",
			);
	} catch {}
	return ctrl(
		"failed",
		via,
		"Codex did not confirm the skill request. Check the conversation before retrying.",
	);
}
