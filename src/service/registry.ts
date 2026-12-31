import { lstat, readFile, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { RESERVED_ADDRESS_NAMES, stripAgentPrefix } from "../address.ts";
import { exec } from "../exec.ts";
import { cachedGitInfo, type GitInfo, gitInfoAsync, slug } from "../git.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityMcpHost,
} from "../harnesses/antigravity-ident.ts";
import { readClaudeSession } from "../harnesses/claude-ident.ts";
import {
	attachedDriver,
	DRIVERS,
	driverFor,
	pushFor,
} from "../harnesses/index.ts";
import {
	harnessNameOf,
	NAME_KEY,
	NAME_SOURCE_KEY,
	type NameSource,
	pulsarNameFor,
} from "../harnesses/names.ts";
import type {
	HarnessDriver,
	InterruptOutcome,
	Scanned,
	TerminalCommandWait,
} from "../harnesses/types.ts";
import type { NeedsYou } from "../http/wire.ts";
import { neutralizeHumanTag, operatorName } from "../human-tag.ts";
import { daemonLog, debugLog } from "../log.ts";
import {
	execLsof,
	freshProcessSnapshot,
	pidAlive,
	processStart,
} from "../processes.ts";
import { prFromRefs, prFromText, repoOf } from "../prs.ts";
import { fail } from "../rpc.ts";
import { matches, parseSelector } from "../selector.ts";
import type { Store } from "../store.ts";
import { autoTags, isAutoTag } from "../tags.ts";
import type {
	Agent,
	AgentStatus,
	InboundPolicy,
	Message,
	PublicAgent,
	Registration,
} from "../types.ts";
import { agentIdOf, type Caller, OPERATOR_ID } from "./caller.ts";
import type { EventBus } from "./events.ts";
import { LIMITS } from "./limits.ts";
import { Liveness } from "./liveness.ts";
import { NativeHookProofs } from "./native-hook-proofs.ts";
import {
	isAddress,
	isLocalSubagentId,
	isRemote,
	type PoolView,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import { claudeModes } from "./recorded-mode.ts";
import type { Sessions } from "./sessions.ts";
import {
	type QuietStatus,
	type StatusState,
	statusTransition,
} from "./status-state.ts";
import {
	defined,
	delivered,
	newId,
	storedSenderHarness,
	toPublic,
} from "./util.ts";
import type { Waiters } from "./waiters.ts";

const RESERVED_NAMES = RESERVED_ADDRESS_NAMES;

export const FORMER_NAME_MS = 15 * 60_000;

export interface SetIdentityInput {
	name?: string;
	tagsAdd?: string[];
	tagsRemove?: string[];
	cwd?: string;
	activity?: string | null;
	summary?: string | null;
	model?: string | null;
	inbound?: InboundPolicy;
	inheritFrom?: string;
}

const NO_GIT: GitInfo = { project: null, branch: null, worktree: null };

async function gitFor(
	cwds: Array<string | null>,
): Promise<Map<string, GitInfo>> {
	const unique = [...new Set(cwds.filter((c): c is string => !!c))];
	const infos = await Promise.all(unique.map((c) => gitInfoAsync(c)));
	return new Map(unique.map((c, i) => [c, infos[i]!]));
}

export const USER_PREFIX = "user:";
const NEEDS_YOU_TAG = "needs:you";

function reservedTag(tag: string) {
	return tag.startsWith("machine:") || tag.startsWith("needs:");
}

export type { NeedsYou } from "../http/wire.ts";

const NATIVE_TURN_MAX_AGE = 30 * 60_000;

export interface UpsertInput {
	harness: Agent["harness"];
	sessionId: string | null;
	pid: number | null;
	cwd: string | null;
	project: string | null;
	branch: string | null;
	tags: string[];
	name?: string;
	meta: Record<string, string>;
	registered: boolean;
	status?: AgentStatus;
	model?: string | null;
}

const UNCONFIRMED_TERMINAL_SCANS = 2;

export class Registry {
	readonly claudeTurnStops: ClaudeTurnStops;
	private agents = new Map<string, Agent>();
	private repoUrls = new Map<string, string | null>();
	private users = new Map<string, Agent>();
	private userAgents = new WeakSet<Agent>();
	sharedVersion: () => number = () => 0;
	private viewCache = new WeakMap<Agent, { key: string; pub: PublicAgent }>();
	private needs = new Map<string, NeedsYou>();
	private terminalSeen = new Map<string, string | TerminalCommandWait>();
	private terminalUnconfirmed = new Map<string, number>();

	terminalCommands(id: string): string[] | undefined {
		const wait = this.terminalSeen.get(id);
		return typeof wait === "object" && this.needs.get(id)?.reason === "terminal"
			? wait.commands
			: undefined;
	}
	private readonly store: Store;
	private readonly sessions: Sessions;
	private readonly events: EventBus;
	private readonly waiters: Waiters;
	private readonly nativeHooks: NativeHookProofs;
	private readonly liveness: Liveness;
	private readonly scanSeenUntil = new Map<string, number>();
	private readonly activity = new WeakMap<
		Agent,
		{ label: string; resumeKey: string | undefined }
	>();
	private _version = 1;
	private bumpVersion() {
		this._version++;
	}

	private emitAgent(
		agent: Agent,
		action: "update" | "gone" = "update",
		useView = false,
	) {
		this.bumpVersion();
		this.events.emit("agent", {
			action,
			agent: useView ? this.view(agent) : toPublic(agent),
		});
	}

	private replacePrefixedTag(
		agent: Agent,
		prefix: string,
		prev: string,
		next: string,
	) {
		agent.tags = agent.tags.filter((t) => !prev || t !== `${prefix}:${prev}`);
		if (next && !agent.tags.includes(`${prefix}:${next}`))
			agent.tags.push(`${prefix}:${next}`);
	}

	get stateVersion(): string {
		return `${this._version}:${this.sessions.version}:${this.sharedVersion()}:${this.pool?.version?.() ?? 0}`;
	}

	closed = false;
	machine: string;
	onRelease: (agent: Agent) => void = () => {};
	/** What an agent still waits for when the shown reason ends. */
	pendingNeeds: (agentId: string) => Omit<NeedsYou, "since"> | null = () =>
		null;
	onGone?: (agent: Agent) => void;
	onSessionClosed?: (agent: Agent) => void;
	onBack?: (agent: Agent) => void;
	onNativeHookChange?: (agent: Agent) => void;
	pool: PoolView | null = null;
	private remoteCache: {
		key: string;
		list: Agent[];
		topLevel: Agent[];
		byId: Map<string, Agent>;
	} | null = null;

	constructor(deps: {
		store: Store;
		sessions: Sessions;
		events: EventBus;
		waiters: Waiters;
		machine: string;
	}) {
		this.machine = deps.machine;
		this.store = deps.store;
		this.claudeTurnStops = new ClaudeTurnStops(this.store, () => this.closed);
		this.sessions = deps.sessions;
		this.events = deps.events;
		this.waiters = deps.waiters;
		this.liveness = new Liveness({
			support: (agent) => attachedDriver(agent)?.liveness ?? null,
			connected: (agent) => this.sessions.forAgent(agent.id).length > 0,
			scanned: (agent) => (this.scanSeenUntil.get(agent.id) ?? 0) > Date.now(),
			hostMatches: (agent, args) =>
				driverFor(agent.harness)?.matchProcess(args) ?? false,
		});
		this.nativeHooks = new NativeHookProofs(
			this.store,
			(apply) => {
				const agents = this.live().filter(
					(agent) => agent.harness === "antigravity",
				);
				const previous = agents.map((agent) => this.hasNativeHook(agent));
				apply();
				for (const [index, agent] of agents.entries()) {
					if (previous[index] === this.hasNativeHook(agent)) continue;
					this.emitAgent(agent, "update", true);
					this.onNativeHookChange?.(agent);
				}
			},
			() => this.closed,
		);
	}

	get(id: string): Agent | undefined {
		return this.agents.get(id);
	}

	observedSubagents: () => Agent[] = () => [];
	readonly childReportsStatus = new WeakSet<Agent>();
	hasNativePiChildren: (parent: Agent) => boolean = () => false;
	observedSubagent: (id: string) => Agent | undefined = () => undefined;
	discoveredSubagents: () => Agent[] = () => [];
	discoveredSubagent: (id: string) => Agent | undefined = () => undefined;
	onAttentionChange: (id: string) => void = () => {};
	approvalSubagent: (id: string) => Agent | undefined = () => undefined;
	nativeSubagentAliases: () => Set<string> = () => new Set();
	nativeSubagentTarget: (id: string) => Agent | undefined = () => undefined;

	registerSubagent(agent: Agent) {
		this.agents.set(agent.id, agent);
		this.bumpVersion();
	}

	connectedSubagent(id: string): Agent | undefined {
		const child = this.agents.get(id);
		return child?.meta.subagentOf &&
			child.status !== "gone" &&
			this.sessions.extensionFor(id)
			? child
			: undefined;
	}

	verifiedChildInbox(id: string): Agent | undefined {
		const child = this.agents.get(id);
		if (
			!child?.meta.subagentOf ||
			child.meta.subagentNative !== "1" ||
			child.status === "gone" ||
			!this.sessions
				.forAgent(id)
				.some((caller) => this.sessions.role(caller) === "mcp")
		)
			return undefined;
		return {
			...child,
			reach: "pull",
			meta: { ...child.meta, subagentPull: "inbox" },
		};
	}

	find(id: string): Agent | undefined {
		const registered = this.agents.get(id);
		const local = isLocalSubagentId(id)
			? (this.discoveredSubagent(id) ??
				(registered?.meta.ompChildRoot ? undefined : registered))
			: registered;
		if (local || !isAddress(id)) return local;
		const parts = splitAddress(id);
		if (!parts) return undefined;
		if (parts.machineId === this.store.machineId())
			return this.find(parts.localId);
		this.remoteAgents();
		return this.remoteCache?.byId.get(id);
	}

	legacySubagentTarget(id: string): Agent | undefined {
		const a = splitAddress(id);
		return this.nativeSubagentTarget(
			a?.machineId === this.store.machineId() ? a.localId : id,
		);
	}

	deliveryAgent(id: string): Agent | undefined {
		const address = splitAddress(id);
		const local =
			address?.machineId === this.store.machineId() ? address.localId : id;
		if (this.nativeSubagentAliases().has(local))
			return this.nativeSubagentTarget(local);
		return this.find(id);
	}

	remoteAgents(includeSubagents = false): Agent[] {
		const pool = this.pool;
		if (!pool) return [];
		const quickKey = `${pool.version()}\u0001${this._version}`;
		if (this.remoteCache?.key === quickKey)
			return includeSubagents
				? this.remoteCache.list
				: this.remoteCache.topLevel;
		const localNames = new Set<string>();
		for (const a of this.agents.values())
			if (a.status !== "gone") localNames.add(a.name);
		const remotes = pool.agents();
		const counts = new Map<string, number>();
		for (const a of remotes) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);
		const list = remotes.map((a) =>
			localNames.has(a.name) || (counts.get(a.name) ?? 0) > 1
				? { ...a, name: `${a.name}@${a.machine ?? a.meta.machineId}` }
				: a,
		);
		const topLevel = list.filter(
			(agent) => !isLocalSubagentId(agent.meta.localId ?? ""),
		);
		this.remoteCache = {
			key: quickKey,
			list,
			topLevel,
			byId: new Map(list.map((a) => [a.id, a])),
		};
		return includeSubagents ? list : topLevel;
	}

	delete(id: string) {
		if (!this.closed) this.store.releaseName(id);
		this.liveness.forget(id);
		this.activityAt.delete(id);
		this.scanSeenUntil.delete(id);
		this.agents.delete(id);
		this.statusAt.delete(id);
		this.terminalSeen.delete(id);
		this.terminalUnconfirmed.delete(id);
		this.cancelIdle(id);
		this.clearNeedsYou(id);
		this.bumpVersion();
	}

	idleSettleMs = idleSettleDefault();

	private heldIdle = new Map<
		string,
		{ at: number; status: QuietStatus; timer: ReturnType<typeof setTimeout> }
	>();

	private statusState(agent: Agent): StatusState {
		const held = this.heldIdle.get(agent.id);
		return agent.status === "busy" && held
			? { kind: "settling", next: held.status, at: held.at }
			: { kind: agent.status };
	}

	/** Takes a status report. Returns true while the agent must still show as busy. */
	private settling(
		agent: Agent,
		status: AgentStatus,
		at: number,
		immediate = false,
	): boolean {
		const state = this.statusState(agent);
		const left = this.idleSettleMs - (Date.now() - at);
		const next = statusTransition(
			state,
			status === "busy" || status === "gone"
				? { type: status }
				: {
						type: "quiet",
						status,
						at,
						settle:
							!immediate &&
							!this.closed &&
							this.idleSettleMs > 0 &&
							(state.kind === "settling" || left > 0),
					},
		);
		if (next?.kind !== "settling") {
			this.cancelIdle(agent.id);
			return false;
		}
		const held = this.heldIdle.get(agent.id);
		if (held) {
			held.status = next.next;
			return true;
		}
		const timer = setTimeout(() => this.showIdle(agent.id), left);
		timer.unref?.();
		this.heldIdle.set(agent.id, { at: next.at, status: next.next, timer });
		traceStatus(`${agent.id} idle held (${left} ms)`);
		return true;
	}

	private cancelIdle(id: string) {
		const held = this.heldIdle.get(id);
		if (!held) return;
		clearTimeout(held.timer);
		this.heldIdle.delete(id);
		traceStatus(`${id} idle dropped`);
	}

	private showIdle(id: string) {
		const held = this.heldIdle.get(id);
		if (!held) return;
		const agent = this.agents.get(id);
		const next =
			agent && statusTransition(this.statusState(agent), { type: "settled" });
		this.cancelIdle(id);
		if (!agent || !next || next.kind === "settling" || this.closed) return;
		agent.status = next.kind;
		this.noteStatus(agent, "busy", held.at);
		traceStatus(`${id} -> ${held.status} (since ${held.at})`);
		this.waiters.resolveIdle(agent);
		this.emitAgent(agent);
	}

	settleIdle(now = Date.now()) {
		for (const [id, held] of [...this.heldIdle])
			if (now - held.at >= this.idleSettleMs) this.showIdle(id);
	}

	clearHeld() {
		for (const id of [...this.heldIdle.keys()]) this.cancelIdle(id);
	}

	private statusAt = new Map<string, number>();
	// Presence scans refresh lastSeen even for quiet sessions. Keep work timestamps separate.
	private activityAt = new Map<string, number>();
	lastActivity(agent: Agent) {
		if (isRemote(agent) || agent.status === "gone") return agent.lastSeen;
		return Math.max(
			this.activityAt.get(agent.id) ?? this.statusSince(agent),
			this.needsYou(agent.id)?.since ?? 0,
		);
	}
	recordActivity(id: string, at: number) {
		const a = this.agents.get(id);
		if (
			!a ||
			a.status === "gone" ||
			!Number.isFinite(at) ||
			at <= 0 ||
			at > Date.now() + 60000
		)
			return;
		if (at <= (this.activityAt.get(id) ?? 0)) return;
		this.activityAt.set(id, Math.min(at, Date.now()));
		this.emitAgent(a, "update", true);
	}

	private noteStatus(
		agent: Agent,
		was: AgentStatus | undefined,
		at = Date.now(),
	) {
		if (shown(was) === shown(agent.status)) return;
		this.statusAt.set(agent.id, at);
		if (was !== undefined) {
			if (was !== "gone" && was !== "unknown" && agent.status !== "gone")
				this.activityAt.set(
					agent.id,
					Math.max(at, this.activityAt.get(agent.id) ?? 0),
				);
			this.emitStatus(agent, was, at);
		}
	}

	private emitStatus(agent: Agent, from: AgentStatus, at: number) {
		this.events.emit("agent:status", {
			agentId: agent.id,
			from,
			to: agent.status,
			at,
		});
	}

	statusSince(agent: Agent): number {
		return this.statusAt.get(agent.id) ?? agent.createdAt;
	}

	setNeedsYou(agentId: string, needs: Omit<NeedsYou, "since"> | null) {
		needs ??= this.pendingNeeds(agentId);
		if (!needs) return this.clearNeedsYou(agentId);
		if (
			!this.agents.has(agentId) &&
			agentId !== OPERATOR_ID &&
			!this.approvalSubagent(agentId)
		)
			return;
		const value: NeedsYou = { ...needs, since: Date.now() };
		this.needs.set(agentId, value);
		this.emitAttention(agentId, value);
	}

	private clearNeedsYou(agentId: string) {
		if (this.needs.delete(agentId)) this.emitAttention(agentId, null);
	}

	private emitAttention(agentId: string, needsYou: NeedsYou | null) {
		this.bumpVersion();
		this.events.emit("attention", { agentId, needsYou });
		this.onAttentionChange(agentId);
	}

	needsYou(agentId: string): NeedsYou | null {
		return isAddress(agentId)
			? (this.pool?.needsYou(agentId) ?? null)
			: (this.needs.get(agentId) ?? null);
	}

	needingYou(): Agent[] {
		return [...this.needs.entries()]
			.sort((a, b) => a[1].since - b[1].since)
			.flatMap(([id]) => {
				const agent =
					this.agents.get(id) ??
					this.approvalSubagent(id) ??
					(id === OPERATOR_ID ? this.operator() : undefined);
				return agent && agent.status !== "gone" ? [agent] : [];
			});
	}

	hasNativeHook(agent: Agent) {
		if (!agent.meta.subagentOf) return this.nativeHooks.has(agent);
		const parent = this.get(agent.meta.subagentOf);
		return (
			!!parent &&
			parent.status !== "gone" &&
			!!attachedDriver(parent)?.subagents?.invocationHook &&
			this.nativeHooks.has(parent)
		);
	}

	refreshNativeHooks() {
		return this.nativeHooks.refresh();
	}

	noteNativeHook(agent: Agent, birth: string | null, revision: unknown) {
		const current = this.get(agent.id);
		if (
			!current ||
			current.pid !== agent.pid ||
			current.status === "gone" ||
			current.meta.processStart !== agent.meta.processStart
		)
			return;
		if (
			birth &&
			current.meta.processStart &&
			birth !== current.meta.processStart
		)
			return;
		const existed = this.nativeHooks.has(current);
		if (birth) current.meta.processStart ??= birth;
		this.nativeHooks.observe(current, birth, revision);
		if (!existed) this.emitAgent(current, "update", true);
	}

	wakeRelay(agent: Agent) {
		if (
			agent.meta.acpChildPrompt === "1" &&
			agent.meta.acpChild === "1" &&
			splitSubagentId(agent.id)?.parentId === agent.meta.subagentOf &&
			agent.meta.subagentOf &&
			agent.sessionId
		) {
			const parent = this.get(agent.meta.subagentOf);
			if (parent?.meta.acp === "1" && parent.sessionId !== agent.sessionId)
				return this.sessions.extensionFor(parent.id);
		}
		const own = this.sessions.wakeFor(agent.id);
		if (own || !agent.meta.subagentOf || !agent.sessionId) return own;
		const relay = this.sessions.wakeFor(agent.meta.subagentOf);
		return relay && this.sessions.supports(relay, "wake-children")
			? relay
			: undefined;
	}

	canSteer(agent: Agent): boolean {
		const ext = this.sessions.extensionFor(agent.id);
		if (ext)
			return agent.meta.acp === "1"
				? agent.meta.acpSteer === "1"
				: this.sessions.supports(ext, "steer");
		if (this.hasNativeHook(agent)) return true;
		if (this.wakeRelay(agent))
			return (
				(agent.harness === "antigravity" && agent.meta.acp !== "1") ||
				(agent.meta.acpChildPrompt === "1" && agent.meta.acpChildSteer === "1")
			);
		if (this.reachOf(agent) !== "push") return false;
		return pushFor(agent)?.canSteer?.(agent) === true;
	}

	private readonly nativeTurnStatus = new WeakMap<
		Agent,
		{ status: "idle" | "busy"; at: number }
	>();

	private readonly backgroundOnly = new Set<string>();
	onBetweenTurns: (agent: Agent) => void = () => {};

	/** The harness counts as busy, but only background work runs. It can start a turn. */
	betweenTurns(agent: Agent): boolean {
		return agent.status === "busy" && this.backgroundOnly.has(agent.id);
	}

	noteBetweenTurns(agent: Agent, between: boolean) {
		if (!between || agent.status !== "busy") {
			this.backgroundOnly.delete(agent.id);
			return;
		}
		if (this.backgroundOnly.has(agent.id)) return;
		this.backgroundOnly.add(agent.id);
		this.onBetweenTurns(agent);
	}

	needsNativeTurnStatus(agent: Agent, signal: unknown): boolean {
		if (signal !== "idle" && signal !== "busy") return false;
		const saved = this.nativeTurnStatus.get(agent);
		return (
			!saved ||
			saved.status !== signal ||
			Date.now() - saved.at > NATIVE_TURN_MAX_AGE
		);
	}

	noteNativeTurnStatus(agent: Agent, signal: unknown) {
		if (signal !== "idle" && signal !== "busy") return;
		if (
			this.get(agent.id) !== agent ||
			!agent.meta.processStart ||
			!this.hasNativeHook(agent)
		)
			return;
		const changed = this.nativeTurnStatus.get(agent)?.status !== signal;
		const at = Date.now();
		this.nativeTurnStatus.set(agent, { status: signal, at });
		if (changed || agent.status !== signal)
			this.applyLiveStatus(agent, signal, at, signal === "idle");
	}

	nativeStopRoot(agent: Agent) {
		const parent = agent.meta.subagentOf
			? this.get(agent.meta.subagentOf)
			: this.get(agent.id);
		if (
			!parent ||
			agent.harness !== "antigravity" ||
			parent.meta.acp === "1" ||
			(agent.status !== "busy" && agent.status !== "unknown") ||
			parent.status === "gone" ||
			!this.hasNativeHook(agent) ||
			!this.nativeHooks.hasPost(parent)
		)
			return;
		if (
			agent.meta.subagentOf &&
			this.discoveredSubagent(agent.id)?.sessionId !== agent.sessionId
		)
			return;
		return parent;
	}

	hasNativeChildCommands(agent: Agent | undefined): boolean {
		if (
			(agent?.harness !== "omp" && agent?.harness !== "pi") ||
			!agent.meta.subagentOf ||
			agent.status === "gone"
		)
			return false;
		const ext = this.sessions.extensionFor(agent.id);
		return !!ext && this.sessions.supports(ext, "commands");
	}

	canStop(agent: Agent): boolean {
		if (agent.status === "gone" || isRemote(agent)) return false;
		if (this.nativeStopRoot(agent) || this.claudeTurnStops.can(agent))
			return true;
		if (agent.meta.acpChild === "1") {
			const parent = this.get(agent.meta.subagentOf ?? "");
			return (
				agent.meta.acpChildCancel === "1" &&
				agent.status === "busy" &&
				!!agent.sessionId &&
				parent?.meta.acp === "1" &&
				agent.sessionId !== parent.sessionId &&
				!!this.sessions.extensionFor(parent.id)
			);
		}
		const ext = this.sessions.extensionFor(agent.id);
		if (ext)
			return (
				!ext.legacyPushOnly &&
				(!isLocalSubagentId(agent.id) || this.sessions.supports(ext, "stop"))
			);
		const driver = attachedDriver(agent);
		if (isLocalSubagentId(agent.id)) {
			const target = this.discoveredSubagent(agent.id);
			if (
				!driver?.subagents?.interruptBySession ||
				!target?.sessionId ||
				target.status === "gone" ||
				target.meta.subagentNative !== "1" ||
				target.meta.subagentPull ||
				target.sessionId !== agent.sessionId ||
				target.sessionId === this.get(target.meta.subagentOf!)?.sessionId
			)
				return false;
		}
		return !!driver?.interrupt && !!driver.canInterrupt?.(agent);
	}

	view(agent: Agent): PublicAgent {
		const cacheKey = `${this.stateVersion}:${this.store.viewVersion}`;
		const cached = this.viewCache.get(agent);
		if (
			cached &&
			cached.key === cacheKey &&
			cached.pub.status === agent.status &&
			cached.pub.inbound === agent.inbound &&
			cached.pub.lastSeen === agent.lastSeen &&
			cached.pub.name === agent.name &&
			cached.pub.activity === (agent.activity ?? cached.pub.activity)
		)
			return cached.pub;
		const out = this.computeView(agent);
		this.viewCache.set(agent, { key: cacheKey, pub: out });
		return out;
	}

	private computeView(agent: Agent): PublicAgent {
		const pub = toPublic(agent);
		if (this.isShared(agent)) {
			pub.shared = true;
			pub.sharedRevision = isRemote(agent)
				? agent.sharedRevision
				: this.localShared(agent);
		}
		const activity = this.activity.get(agent);
		if (agent.activity) {
			pub.activitySource = "self";
		} else if (activity && activity.resumeKey === agent.meta.resumeKey) {
			pub.activity = activity.label;
			pub.activitySource = "tool";
		}
		if (agent.meta.handedOffTo) pub.handedOffTo = agent.meta.handedOffTo;
		const rollingSummary = this.store.getAgentSummary(agent.id);
		if (rollingSummary) pub.rollingSummary = rollingSummary;
		if (!agent.meta.machineId) {
			const driver = attachedDriver(agent);
			const ext = this.sessions.extensionFor(agent.id);
			const extension = !!ext;
			const active = agent.status !== "gone";
			const acp = agent.meta.acp === "1";
			const child = isLocalSubagentId(agent.id);
			const inbox =
				active &&
				(this.hasNativeHook(agent) ||
					(acp && ext && agent.meta.acpToolScope === "1") ||
					(agent.meta.acpChild === "1" &&
						(agent.meta.subagentPull === "inbox" ||
							agent.meta.acpChildInbox === "1") &&
						!!this.sessions.extensionFor(agent.meta.subagentOf ?? "")) ||
					(ext &&
						(this.sessions.supports(ext, "inbox") ||
							(child && agent.meta.acks === "1"))) ||
					this.sessions.hasRole(agent.id, "mcp"));
			const relay = this.sessions.wakeFor(agent.id);
			const wake =
				active && agent.inbound === "accept" && agent.reach === "push";
			const activeExt = active && extension;
			const caps: NonNullable<PublicAgent["capabilities"]> = {
				surface: acp ? "managed-acp" : "attached",
				...defined({
					host: agent.meta.host || undefined,
					childWake:
						relay && this.sessions.supports(relay, "wake-children")
							? true
							: undefined,
				}),
				inbox,
				steer: active && this.canSteer(agent),
				wake,
				stop: this.canStop(agent),
				status:
					active &&
					(agent.meta.subagentObserved === "1" ||
						agent.status === "busy" ||
						agent.status === "idle" ||
						(!child &&
							(extension ||
								(!!driver?.liveStatus && !!agent.sessionId) ||
								!!driver?.scan))),
				transcript: acp || !!driver?.transcript,
				subagents:
					!child &&
					(acp
						? agent.meta.acpSubagents === "1"
						: agent.harness === "pi"
							? this.hasNativePiChildren(agent)
							: !!driver?.subagents),
				...(acp
					? {
							...defined({
								controlsRevision: activeExt
									? agent.meta.acpControlsRevision || undefined
									: undefined,
							}),
							resume: agent.meta.acpResume === "1",
							modes: activeExt && agent.meta.acpModes === "1",
							commands: activeExt && agent.meta.acpCommands === "1",
							skills: activeExt && agent.meta.acpSkills === "1",
							approvals: activeExt,
							questions: activeExt && agent.meta.acpQuestions === "1",
							attachments: activeExt,
							usage: agent.meta.acpUsage === "1",
						}
					: {}),
			};
			pub.capabilities = caps;
			if (
				child &&
				!acp &&
				(agent.harness === "omp" || agent.harness === "pi")
			) {
				pub.capabilities.commands = this.hasNativeChildCommands(agent);
				pub.capabilities.skills = !!(
					pub.capabilities.commands &&
					ext &&
					this.sessions.supports(ext, "skills")
				);
			}
			if (!acp && agent.harness === "antigravity" && !child) {
				const exact =
					active && ANTIGRAVITY_SESSION_ID.test(agent.sessionId ?? "");
				pub.capabilities.commands = exact;
				pub.capabilities.skills = exact && (inbox || wake);
			}
		}
		return {
			...(this.needsYou(agent.id)
				? { ...pub, tags: [...pub.tags, NEEDS_YOU_TAG] }
				: pub),
			...(agent.meta.yolo === "1" ? { yolo: true } : {}),
		};
	}

	all(): Agent[] {
		return [...this.agents.values()];
	}

	private initialNamesUntil = Date.now() + FORMER_NAME_MS;

	uniqueName(wanted: string, selfId: string, provisional = false): string {
		wanted = neutralizeHumanTag(wanted);
		const base = RESERVED_NAMES.has(wanted.toLowerCase())
			? `${wanted}-agent`
			: wanted;
		const taken = new Set(
			[...this.agents.values()]
				.filter((a) => a.id !== selfId && a.status !== "gone")
				.map((a) => a.name),
		);
		const prior = this.store.assignedName(selfId);
		const available = (candidate: string) => {
			if (taken.has(candidate)) return false;
			const owner = this.store.nameOwner(candidate);
			return !owner || owner === selfId;
		};
		const suffix = prior?.name.startsWith(`${base}-`)
			? prior.name.slice(base.length + 1)
			: "";
		const sameBase =
			prior?.base === base ||
			(prior?.base === null &&
				(prior.name === base ||
					(/^[1-9]\d*$/.test(suffix) && Number(suffix) >= 2)));
		if (prior && sameBase && available(prior.name)) {
			if (prior.base === null) this.store.assignName(selfId, base, prior.name);
			return prior.name;
		}
		let name = base;
		for (let i = 2; !available(name); i++) name = `${base}-${i}`;
		if (!provisional || !prior || prior.name.includes("@"))
			this.store.assignName(selfId, base, name);
		return name;
	}

	private defaultName(
		harness: string,
		project: string | null,
		cwd: string | null,
	) {
		return `${harness}@${project ?? (cwd ? slug(basename(cwd)) : "unknown")}`;
	}

	private harnessNameFor(meta: Record<string, string>): string | null {
		return pulsarNameFor(meta);
	}

	private savedSelfName(saved: string | null, fromHarness: string | null) {
		if (!saved || saved.includes("@")) return false;
		return !fromHarness || saved.replace(/-\d+$/, "") !== fromHarness;
	}

	private formerNames = new Map<string, { id: string; until: number }>();

	private rememberName(name: string, id: string) {
		const now = Date.now();
		for (const [old, e] of this.formerNames)
			if (e.until <= now) this.formerNames.delete(old);
		this.formerNames.set(name, { id, until: now + FORMER_NAME_MS });
	}

	private byFormerName(name: string): Agent | undefined {
		const e = this.formerNames.get(name);
		if (!e) return undefined;
		if (e.until <= Date.now()) {
			this.formerNames.delete(name);
			return undefined;
		}
		const agent = this.agents.get(e.id);
		return agent && agent.status !== "gone" ? agent : undefined;
	}

	applyHarnessName(agent: Agent, raw: string, source: NameSource) {
		if (this.agents.get(agent.id) !== agent) return;
		const text = raw.trim().slice(0, 200);
		const before = harnessNameOf(agent.meta)?.raw;
		if (!text) {
			if (!before) return;
			delete agent.meta[NAME_KEY];
			delete agent.meta[NAME_SOURCE_KEY];
			delete agent.meta.claudeName;
			if (agent.meta.nameFrom !== "harness") return;
			agent.meta.nameFrom = "pulsar";
			this.rename(
				agent,
				this.uniqueName(
					this.defaultName(agent.harness, agent.project, agent.cwd),
					agent.id,
				),
			);
			return;
		}
		if (agent.meta[NAME_KEY] === text && agent.meta[NAME_SOURCE_KEY] === source)
			return;
		agent.meta[NAME_KEY] = text;
		agent.meta[NAME_SOURCE_KEY] = source;
		if (agent.meta.nameFrom === "self") return;
		const wanted = pulsarNameFor(agent.meta);
		if (!wanted) return;
		if (agent.meta.nameFrom === "harness" && before === text) return;
		agent.meta.nameFrom = "harness";
		this.rename(agent, this.uniqueName(wanted, agent.id));
	}

	private rename(agent: Agent, name: string) {
		if (name === agent.name) return;
		if (agent.status !== "gone") this.rememberName(agent.name, agent.id);
		agent.name = name;
		this.emitAgent(agent);
	}

	agentId(harness: string, sessionId: string | null, pid: number | null) {
		const h = harness.replaceAll("/", "%2F");
		if (sessionId) return `${h}:${sessionId.replaceAll("/", "%2F")}`;
		if (pid) return `${h}:pid:${pid}`;
		return `${h}:${newId("anon")}`;
	}

	upsert(input: UpsertInput): Agent {
		if (input.harness === "user")
			fail("bad_request", "the harness name `user` is reserved");
		const id = this.agentId(input.harness, input.sessionId, input.pid);
		const now = Date.now();
		const existing = this.agents.get(id);
		const saved = existing ? null : this.store.loadIdentity(id);
		const selfTags =
			saved?.tags ?? existing?.tags.filter((t) => !isAutoTag(t)) ?? [];
		const tags = [...new Set([...input.tags, ...selfTags])];
		const meta = { ...(existing?.meta ?? {}), ...input.meta };
		// A session that resumes in another process left its old tmux pane.
		if (
			existing?.pid &&
			input.pid &&
			existing.pid !== input.pid &&
			!input.meta?.tmux
		)
			delete meta.tmux;
		if (
			existing &&
			!existing.sessionId &&
			existing.meta.resumeKey &&
			existing.meta.resumeKey !== meta.resumeKey
		)
			this.onSessionClosed?.(existing);
		const fromHarness = this.harnessNameFor(meta);
		const live = !!existing && existing.status !== "gone";
		const selfNamed =
			existing?.meta.nameFrom === "self" ||
			(!existing && this.savedSelfName(saved?.name ?? null, fromHarness));
		const [name, nameFrom] = input.name
			? [this.uniqueName(input.name, id), "self"]
			: selfNamed
				? [
						live
							? existing.name
							: this.uniqueName(existing?.name ?? saved?.name ?? id, id),
						"self",
					]
				: fromHarness
					? [
							existing?.meta.nameFrom === "harness" &&
							live &&
							harnessNameOf(existing.meta)?.raw === harnessNameOf(meta)?.raw
								? existing.name
								: this.uniqueName(fromHarness, id),
							"harness",
						]
					: live
						? [existing.name, existing.meta.nameFrom ?? "pulsar"]
						: [
								this.uniqueName(
									this.defaultName(input.harness, input.project, input.cwd),
									id,
									true,
								),
								"pulsar",
							];
		if (live && existing.name !== name) this.rememberName(existing.name, id);
		const previousStatus = existing?.status;
		const agent: Agent = {
			id,
			name,
			harness: input.harness,
			sessionId: input.sessionId,
			pid: input.pid ?? existing?.pid ?? null,
			cwd: input.cwd ?? existing?.cwd ?? null,
			project: input.project ?? existing?.project ?? null,
			branch: input.branch ?? existing?.branch ?? null,
			...this.repoUrlFor(input.cwd ?? existing?.cwd ?? null, existing),
			machine: this.machine,
			tags,
			status: input.status ?? (live ? existing.status : "unknown"),
			model:
				input.model === undefined ? (existing?.model ?? null) : input.model,
			activity: existing?.activity ?? saved?.activity ?? null,
			inbound: existing?.inbound ?? saved?.inbound ?? "accept",
			registered: input.registered || (existing?.registered ?? false),
			reach: "pull",
			lastSeen: now,
			createdAt: existing?.createdAt ?? now,
			meta: { ...meta, nameFrom },
		};
		const sameProcess =
			existing &&
			existing.pid === agent.pid &&
			existing.meta.processStart === agent.meta.processStart;
		if (
			existing &&
			sameProcess &&
			live &&
			existing.meta.gen === agent.meta.gen &&
			existing.meta.resumeKey === agent.meta.resumeKey
		) {
			const fallback = this.activity.get(existing);
			if (fallback && existing.cwd === agent.cwd)
				this.activity.set(agent, fallback);
			this.nativeHooks.transfer(existing, agent);
			const turn = this.nativeTurnStatus.get(existing);
			if (
				turn &&
				this.hasNativeHook(agent) &&
				now - turn.at <= NATIVE_TURN_MAX_AGE &&
				(input.status === undefined ||
					input.status === "unknown" ||
					input.status === turn.status)
			) {
				this.nativeTurnStatus.set(agent, turn);
				if (
					input.status === "unknown" &&
					input.meta.processStart === existing.meta.processStart
				)
					agent.status = turn.status;
			}
		}
		this.finishTags(agent);
		agent.reach = this.reachOf(agent);
		if (existing && !sameProcess && agent.harness === "antigravity")
			this.cancelIdle(id);
		else if (
			input.status !== undefined &&
			existing &&
			this.settling(existing, agent.status, now)
		)
			agent.status = "busy";
		this.agents.set(id, agent);
		this.bumpVersion();
		if (agent.harness === "claude")
			void this.claudeTurnStops.recover(agent).then((recovered) => {
				const current = this.get(id);
				if (
					recovered &&
					!this.closed &&
					current &&
					this.claudeTurnStops.can(current)
				)
					this.emitAgent(current);
			});
		this.noteStatus(agent, previousStatus);
		if (previousStatus !== "idle" && agent.status === "idle")
			this.waiters.resolveIdle(agent);
		if (
			!input.registered &&
			(!existing ||
				!live ||
				(existing.reach === "pull" && agent.reach === "push"))
		)
			this.onBack?.(agent);
		else if (existing && existing.name !== name)
			this.events.emit("agent", { action: "update", agent: toPublic(agent) });
		return agent;
	}

	reachOf(agent: Agent): Agent["reach"] {
		if (this.sessions.extensionFor(agent.id) || this.wakeRelay(agent))
			return "push";
		if (
			agent.meta.subagentPull ||
			(isLocalSubagentId(agent.id) && agent.meta.subagentNative !== "1")
		)
			return "pull";
		return pushFor(agent) ? "push" : "pull";
	}

	discoverySocket?: string;

	private async applyScan(
		found: Scanned[],
		harnesses: Set<string>,
		startedAt: number,
		tracksPid = false,
		partial = false,
		seenFor = 0,
	) {
		const excluded = new Set<string>();
		if (this.discoverySocket) {
			const foreign = await foreignDiscoveryPids(
				found
					.map((row) => row.pid ?? row.discoveryPid ?? 0)
					.filter((pid) => pid > 0),
				this.discoverySocket,
			);
			found = found.filter((row) => {
				if (!foreign.has(row.pid ?? row.discoveryPid ?? 0)) return true;
				excluded.add(this.agentId(row.harness, row.sessionId, row.pid));
				return false;
			});
		}
		const gits = await gitFor(found.map((s) => s.cwd));
		const provenMcpHosts = new Map<Agent, number>();
		if (!partial && harnesses.has("antigravity") && found.length) {
			const legacy = [...this.agents.values()].filter(
				(agent) =>
					agent.harness === "unknown" &&
					agent.registered &&
					!agent.pid &&
					agent.meta.gen &&
					agent.cwd,
			);
			const table = legacy.length ? await freshProcessSnapshot() : null;
			if (table)
				await Promise.all(
					legacy.slice(0, 32).map(async (agent) => {
						const pid = await antigravityMcpHost(
							agent.meta.gen,
							agent.cwd!,
							table,
						);
						if (pid) provenMcpHosts.set(agent, pid);
					}),
				);
		}
		if (this.closed) return;
		const seen = new Set<string>();
		for (const s of found) {
			if (
				s.harness === "antigravity" &&
				s.pid &&
				s.sessionId === `pid:${s.pid}` &&
				s.meta.processStart
			) {
				const prior = [...this.agents.values()].find(
					(a) =>
						a.harness === s.harness &&
						a.pid === s.pid &&
						a.status !== "gone" &&
						a.meta.processStart === s.meta.processStart &&
						ANTIGRAVITY_SESSION_ID.test(a.sessionId ?? ""),
				);
				if (prior) {
					seen.add(prior.id);
					prior.lastSeen = Date.now();
					this.unconfirmedTerminalWait(prior);
					continue;
				}
			}
			const current = this.agents.get(
				this.agentId(s.harness, s.sessionId, s.pid),
			);
			if (
				current?.meta.acp === "1" ||
				(current &&
					(current.lastSeen > startedAt ||
						(this.nativeTurnStatus.get(current)?.at ?? 0) > startedAt))
			) {
				seen.add(current.id);
				continue;
			}
			const git = (s.cwd && gits.get(s.cwd)) || NO_GIT;
			const agent = this.upsert({
				harness: s.harness,
				sessionId: s.pidOnly ? null : s.sessionId,
				pid: s.pid,
				cwd: s.cwd,
				project: git.project,
				branch: git.branch,
				tags: autoTags(s.harness, git),
				meta: s.meta,
				registered: false,
				status: s.status,
				model: s.model ?? undefined,
			});
			seen.add(agent.id);
			this.noteBetweenTurns(agent, s.betweenTurns === true);
			if (seenFor) this.scanSeenUntil.set(agent.id, Date.now() + seenFor);
			if (s.waitingFor !== undefined)
				this.applyTerminalWait(agent, s.waitingFor);
		}
		const missed: Agent[] = [];
		const byPid = new Map<number, Agent | null>();
		if (tracksPid)
			for (const id of seen) {
				const a = this.agents.get(id);
				if (a?.pid) byPid.set(a.pid, byPid.has(a.pid) ? null : a);
			}
		for (const agent of this.agents.values()) {
			if (isLocalSubagentId(agent.id)) continue;
			const detected = byPid.get(agent.pid ?? provenMcpHosts.get(agent) ?? 0);
			if (
				agent.harness === "unknown" &&
				agent.registered &&
				agent.status !== "gone" &&
				agent.cwd &&
				detected?.cwd === agent.cwd &&
				detected.harness === "antigravity" &&
				!this.needs.has(agent.id)
			) {
				this.rememberName(agent.name, detected.id);
				this.retireSession(agent, detected);
				continue;
			}
			if (
				agent.meta.acp === "1" ||
				!harnesses.has(agent.harness) ||
				seen.has(agent.id) ||
				agent.status === "gone" ||
				agent.createdAt >= startedAt
			)
				continue;
			if (excluded.has(agent.id)) {
				if (!this.sessions.forAgent(agent.id).length) this.markGone(agent);
				continue;
			}
			const current = agent.pid ? byPid.get(agent.pid) : undefined;
			if (current === null) continue;
			if (partial && !current) {
				this.unconfirmedTerminalWait(agent);
				continue;
			}
			if (
				current &&
				agent.meta.processStart &&
				current.meta.processStart &&
				agent.meta.processStart !== current.meta.processStart
			) {
				if (!this.sessions.forAgent(agent.id).length) this.markGone(agent);
				continue;
			}
			if (current) {
				if (!this.needs.has(agent.id)) {
					const rekey =
						agent.pid &&
						agent.id === `${agent.harness}:pid:${agent.pid}` &&
						agent.harness === current.harness &&
						current.sessionId &&
						current.id !== agent.id &&
						agent.meta.processStart &&
						agent.meta.processStart === current.meta.processStart;
					this.retireSession(agent, current);
					if (rekey)
						this.events.emit("sessionRekey", {
							from: agent.id,
							to: current.id,
						});
				}
			} else if (agent.lastSeen < startedAt) {
				// A missing row says nothing about the turn. Check the other sources.
				this.scanSeenUntil.delete(agent.id);
				missed.push(agent);
			}
		}
		if (missed.length) await this.judgeLiveness(missed);
	}

	private unconfirmedTerminalWait(agent: Agent) {
		if (this.needs.get(agent.id)?.reason !== "terminal") {
			this.terminalUnconfirmed.delete(agent.id);
			return;
		}
		const misses = (this.terminalUnconfirmed.get(agent.id) ?? 0) + 1;
		if (misses < UNCONFIRMED_TERMINAL_SCANS) {
			this.terminalUnconfirmed.set(agent.id, misses);
			return;
		}
		this.terminalUnconfirmed.delete(agent.id);
		this.terminalSeen.delete(agent.id);
		this.clearNeedsYou(agent.id);
	}

	private applyTerminalWait(agent: Agent, waitingFor: Scanned["waitingFor"]) {
		this.terminalUnconfirmed.delete(agent.id);
		const current = this.needs.get(agent.id);
		const seen = this.terminalSeen.get(agent.id);
		if (waitingFor) this.terminalSeen.set(agent.id, waitingFor);
		else this.terminalSeen.delete(agent.id);
		const same =
			typeof waitingFor === "object" && waitingFor && typeof seen === "object"
				? seen.step === waitingFor.step &&
					seen.commands.length === waitingFor.commands.length &&
					seen.commands.every((cmd, i) => cmd === waitingFor.commands[i])
				: seen === waitingFor;
		if (waitingFor && !same) {
			if (current?.reason === "terminal") this.clearNeedsYou(agent.id);
			return;
		}
		const relayed =
			!!agent.pid &&
			[...this.needs.entries()].some(
				([id, n]) =>
					id !== agent.id &&
					n.reason === "approval" &&
					this.agents.get(id)?.pid === agent.pid,
			);
		if (!waitingFor || relayed) {
			if (current?.reason === "terminal") this.clearNeedsYou(agent.id);
			return;
		}
		const detail =
			typeof waitingFor === "string"
				? `Waiting in the terminal: ${waitingFor}`.slice(0, 200)
				: "Command approval";
		if (current && (current.reason !== "terminal" || current.detail === detail))
			return;
		debugLog(
			`terminal wait ${agent.harness} ${agent.id} status=${agent.status}: ${detail}`,
		);
		this.setNeedsYou(agent.id, { reason: "terminal", detail });
	}

	async runScan(harness: string, scan: NonNullable<HarnessDriver["scan"]>) {
		const startedAt = Date.now();
		const pids = [...this.agents.values()]
			.filter(
				(agent) =>
					agent.harness === harness &&
					(scan.discoveryOnly || agent.meta.acp !== "1") &&
					agent.status !== "gone" &&
					agent.pid !== null,
			)
			.map((agent) => agent.pid!);
		const seenFor = Math.max(15_000, scan.intervalMs * 3);
		const found = await scan.sessions(
			pids,
			scan.discoveryOnly
				? (rows) =>
						this.applyScan(
							rows,
							new Set([harness]),
							startedAt,
							false,
							true,
							seenFor,
						)
				: undefined,
		);
		await this.applyScan(
			Array.isArray(found) ? found : found.sessions,
			new Set([harness]),
			startedAt,
			scan.tracksPid === true,
			!Array.isArray(found),
			seenFor,
		);
	}

	retireSession(old: Agent, current: Agent) {
		if (old.id === current.id) return;
		for (const c of this.sessions.forAgent(old.id)) {
			if (this.sessions.role(c) === "wake") {
				c.close?.("The native conversation changed.");
				continue;
			}
			c.principal = { kind: "agent", agentId: current.id };
			this.sessions.bind(c);
		}
		this.store.reassign(old.id, current.id);
		this.waiters.reassign(old.id, current.id);
		if (old.registered) current.registered = true;
		for (const key of ["acks", "resumeKey", "tmux"])
			if (old.meta[key] && !current.meta[key])
				current.meta[key] = old.meta[key]!;
		if (current.inbound === "accept" && old.inbound !== "accept")
			current.inbound = old.inbound;
		current.reach = this.reachOf(current);
		this.delete(old.id);
		const was = old.status;
		this.claudeTurnStops.forget(old.id);
		old.status = "gone";
		old.lastSeen = Date.now();
		this.onSessionClosed?.(old);
		if (was !== "gone") this.emitStatus(old, was, old.lastSeen);
		this.events.emit("agent", { action: "gone", agent: toPublic(old) });
		this.events.emit("agent", { action: "update", agent: toPublic(current) });
		if (current.status === "idle") this.waiters.resolveIdle(current);
	}

	scanners() {
		return DRIVERS.flatMap((d) => (d.scan ? [{ id: d.id, scan: d.scan }] : []));
	}

	markGone(agent: Agent) {
		if (!statusTransition(this.statusState(agent), { type: "gone" })) return;
		this.terminalSeen.delete(agent.id);
		this.liveness.forget(agent.id);
		this.scanSeenUntil.delete(agent.id);
		if (!this.closed) {
			this.store.releaseName(agent.id);
			this.claudeTurnStops.forget(agent.id);
		}
		this.clearNeedsYou(agent.id);
		this.cancelIdle(agent.id);
		const was = agent.status;
		agent.status = "gone";
		this.backgroundOnly.delete(agent.id);
		this.noteStatus(agent, was);
		agent.lastSeen = Date.now();
		this.emitAgent(agent, "gone");
		if (!isLocalSubagentId(agent.id)) this.waiters.resolveGone(agent);
		this.onSessionClosed?.(agent);
		this.onGone?.(agent);
	}

	async refreshGit() {
		const gits = await gitFor(this.live().map((a) => a.cwd));
		if (this.closed) return;
		for (const agent of this.live()) {
			const git = agent.cwd ? gits.get(agent.cwd) : undefined;
			if (git) this.applyGit(agent, git);
		}
	}

	private applyGit(agent: Agent, git: GitInfo) {
		const before = agent.tags;
		const changed =
			agent.project !== git.project || agent.branch !== git.branch;
		agent.project = git.project;
		agent.branch = git.branch;
		agent.tags = [
			...autoTags(agent.harness, git),
			...before.filter((t) => !isAutoTag(t)),
		];
		this.finishTags(agent);
		if (changed || agent.tags.join() !== before.join()) this.emitAgent(agent);
		if (changed) this.events.emit("git", { agentId: agent.id });
	}

	private finishTags(agent: Agent) {
		const base = agent.tags.filter(
			(t) => !t.startsWith("model:") && !reservedTag(t),
		);
		agent.tags = [
			...new Set([
				...base,
				...(agent.model ? [`model:${agent.model}`] : []),
				...(agent.machine ? [`machine:${agent.machine}`] : []),
			]),
		];
	}

	setMachine(name: string) {
		if (!name || name === this.machine) return;
		this.machine = name;
		for (const agent of this.agents.values()) {
			agent.machine = name;
			this.finishTags(agent);
			if (agent.status !== "gone")
				this.events.emit("agent", { action: "update", agent: toPublic(agent) });
		}
		this.bumpVersion();
	}

	async refreshPrs() {
		const byCwd = new Map<
			string,
			Promise<[{ slug: string | null; url: string | null }, number | null]>
		>();
		for (const agent of this.live()) {
			if (!agent.cwd) continue;
			let repo = byCwd.get(agent.cwd);
			if (!repo) {
				const cwd = agent.cwd;
				repo = stat(cwd)
					.then(
						() => false,
						(error) => (error as NodeJS.ErrnoException).code === "ENOENT",
					)
					.then((missing) =>
						missing
							? [{ slug: null, url: null }, null]
							: Promise.all([repoOf(cwd), prFromRefs(cwd)]),
					);
				byCwd.set(cwd, repo);
			}
			const [{ slug, url }, fromRefs] = await repo;
			// A transcript link counts only for this repository, so do not read the
			// transcript without one.
			const pr =
				fromRefs ??
				(slug
					? prFromText(
							(await attachedDriver(agent)?.sessionLog?.(agent)) ?? "",
							slug,
						)
					: null);
			if (this.closed) return;
			this.repoUrls.set(agent.cwd, url);
			if (agent.status === "gone") continue;
			let changed = false;
			if (agent.repoUrl !== url) {
				agent.repoUrl = url;
				changed = true;
			}
			const next = pr ? String(pr) : "";
			const prev = agent.meta.autoPr ?? "";
			if (next !== prev) {
				this.replacePrefixedTag(agent, "pr", prev, next);
				agent.meta.autoPr = next;
				changed = true;
			}
			if (changed) {
				this.emitAgent(agent);
				this.events.emit("git", { agentId: agent.id });
			}
		}
		for (const cwd of this.repoUrls.keys())
			if (!byCwd.has(cwd)) this.repoUrls.delete(cwd);
	}

	setAutoIssue(agent: Agent, n: number | null, from: string | null) {
		const next = n ? String(n) : "";
		const prev = agent.meta.autoIssue ?? "";
		const source = next ? (from ?? "") : "";
		const hasTag = !next || agent.tags.includes(`issue:${next}`);
		if (next === prev && hasTag && (agent.meta.issueFrom ?? "") === source)
			return;
		this.replacePrefixedTag(agent, "issue", prev, next);
		agent.meta.autoIssue = next;
		agent.meta.issueFrom = source;
		if (agent.status !== "gone") this.emitAgent(agent);
	}

	private repoUrlFor(
		cwd: string | null,
		existing: Agent | undefined,
	): { repoUrl?: string | null } {
		const url =
			cwd && this.repoUrls.has(cwd)
				? this.repoUrls.get(cwd)
				: existing?.repoUrl;
		return url === undefined ? {} : { repoUrl: url };
	}

	async refreshActivity() {
		for (const agent of this.live()) {
			const read = attachedDriver(agent)?.activity;
			if (!read || agent.activity) continue;
			const resumeKey = agent.meta.resumeKey;
			let label: string | null;
			try {
				label = await read(agent);
			} catch {
				continue;
			}
			if (this.closed) return;
			if (
				this.agents.get(agent.id) !== agent ||
				agent.status === "gone" ||
				agent.meta.resumeKey !== resumeKey
			)
				continue;
			const previous = this.activity.get(agent);
			if (label === previous?.label && resumeKey === previous.resumeKey)
				continue;
			if (label === null && !previous) continue;
			if (label) this.activity.set(agent, { label, resumeKey });
			else this.activity.delete(agent);
			this.emitAgent(agent, "update", true);
		}
	}

	confirmModel(agent: Agent, model: string) {
		const current = this.agents.get(agent.id);
		if (
			!current ||
			current.status === "gone" ||
			current.pid !== agent.pid ||
			current.meta.resumeKey !== agent.meta.resumeKey ||
			current.model === model
		)
			return;
		current.model = model;
		this.finishTags(current);
		this.emitAgent(current, "update", true);
	}

	async refreshModels() {
		for (const agent of this.live()) {
			if (
				!agent.sessionId &&
				((agent.harness !== "omp" && agent.harness !== "pi") ||
					!agent.pid ||
					agent.model)
			)
				continue;
			const read = attachedDriver(agent)?.model;
			const previous = agent.model;
			const model = read ? await read(agent) : null;
			if (this.closed) return;
			if (
				model &&
				agent.model === previous &&
				model !== agent.model &&
				(agent.sessionId || !agent.model) &&
				this.get(agent.id) === agent &&
				agent.status !== "gone"
			) {
				agent.model = model;
				this.finishTags(agent);
				this.emitAgent(agent, "update", true);
			}
		}
	}

	private deadProcess(a: Agent): boolean {
		return (
			a.status !== "gone" &&
			!!a.pid &&
			!attachedDriver(a)?.liveness?.probe &&
			!pidAlive(a.pid) &&
			this.sessions.forAgent(a.id).length === 0
		);
	}

	/**
	 * Ends an agent whose process has exited and whose connections are closed,
	 * without waiting for a liveness pass (on Windows that pass is slow).
	 */
	settleDead(a: Agent): boolean {
		if (!this.deadProcess(a)) return false;
		this.markGone(a);
		return true;
	}

	sweep() {
		const now = Date.now();
		if (this.initialNamesUntil && now >= this.initialNamesUntil) {
			const live = [...this.agents.values()].filter((a) => a.status !== "gone");
			this.store.releaseAbsentNames(live.map((a) => a.id));
			for (const agent of live) {
				if (
					agent.meta.nameFrom === "pulsar" &&
					this.store.assignedName(agent.id)?.name !== agent.name
				) {
					this.store.assignName(
						agent.id,
						this.defaultName(agent.harness, agent.project, agent.cwd),
						agent.name,
					);
				}
			}
			this.initialNamesUntil = 0;
		}
		for (const agent of [...this.agents.values()]) {
			if (agent.status === "gone" && now - agent.lastSeen > LIMITS.goneGraceMs)
				this.delete(agent.id);
		}
		void this.reconcileLiveness();
	}

	private livenessRun: Promise<void> | null = null;
	private livenessAgain = false;

	/** Ends every local agent whose session the liveness engine proves stopped. */
	reconcileLiveness(): Promise<void> {
		if (this.livenessRun) {
			this.livenessAgain = true;
			return this.livenessRun;
		}
		this.livenessRun = (async () => {
			do {
				this.livenessAgain = false;
				await this.judgeLiveness().catch((e) =>
					debugLog(`liveness check failed: ${(e as Error).message}`),
				);
			} while (this.livenessAgain && !this.closed);
		})().finally(() => {
			this.livenessRun = null;
		});
		return this.livenessRun;
	}

	private async judgeLiveness(rows = [...this.agents.values()]) {
		const agents = rows.filter(
			(a) => a.status !== "gone" && !isLocalSubagentId(a.id),
		);
		if (!agents.length) return;
		const verdict = await this.liveness.judge(agents);
		if (this.closed) return;
		for (const a of agents) {
			if (this.agents.get(a.id) !== a || a.status === "gone") continue;
			const state = verdict.get(a.id);
			if (state === "dead") this.markGone(a);
			else if (state === "unknown" && a.status !== "unknown") {
				this.setStatus(a, "unknown");
				this.emitAgent(a);
			}
		}
	}

	live(includeSubagents = false): Agent[] {
		const alive = [...this.agents.values()].filter((a) => {
			if (
				isLocalSubagentId(a.id) &&
				(!includeSubagents || !this.discoveredSubagent(a.id))
			)
				return false;
			return a.status !== "gone" && !this.settleDead(a);
		});
		return this.withNativeSubagents(alive, includeSubagents);
	}

	private withNativeSubagents(
		agents: Agent[],
		includeSubagents: boolean,
	): Agent[] {
		const aliases = this.nativeSubagentAliases();
		const children = includeSubagents ? this.discoveredSubagents() : [];
		if (!aliases.size && !children.length && !includeSubagents) return agents;
		const unique = new Map(
			agents
				.filter((agent) => !aliases.has(agent.id))
				.map((agent) => [
					agent.id,
					isLocalSubagentId(agent.id) && agent.status !== "gone"
						? (this.discoveredSubagent(agent.id) ?? agent)
						: agent,
				]),
		);
		for (const child of children) {
			const current = unique.get(child.id);
			if (!current || current.status === "gone") unique.set(child.id, child);
		}
		return [...unique.values()];
	}

	markedShared: (agent: Agent) => boolean = () => false;
	localShared: (agent: Agent) => number = () => 0;

	isShared(agent: Agent) {
		return isRemote(agent)
			? agent.shared === true
			: this.localShared(agent) > 0;
	}

	sharedActor(agent: Agent): boolean {
		if (this.isShared(agent) || (!isRemote(agent) && this.markedShared(agent)))
			return true;
		const parent = agent.meta.subagentOf ?? splitSubagentId(agent.id)?.parentId;
		if (!parent) return false;
		const root = this.get(parent);
		return !root || this.isShared(root) || this.markedShared(root);
	}

	canDiscover(caller: Agent, target: Agent) {
		return !this.sharedActor(caller) || this.isShared(target);
	}

	list(
		selectorText: string,
		includeGone = false,
		caller?: Agent,
	): PublicAgent[] {
		const trimmed = selectorText.trim();
		const normalized = trimmed.startsWith("select:")
			? trimmed.slice(7).trim() || "*"
			: trimmed.startsWith("agent:")
				? trimmed.slice(6).trim()
				: trimmed || "*";
		const exactAgentTarget = trimmed.startsWith("agent:") ? normalized : null;
		const selector = parseSelector(normalized);
		const allowGhostUnknown =
			exactAgentTarget !== null ||
			selector.kind === "name" ||
			(selector.kind === "terms" &&
				selector.terms.some(
					(t) =>
						(t.key === "harness" && t.value.split("|").includes("unknown")) ||
						t.key === "id",
				));
		const local = [...this.agents.values()].filter(
			(a) =>
				includeGone ||
				(a.status !== "gone" &&
					(!isLocalSubagentId(a.id) || this.discoveredSubagent(a.id)) &&
					!this.settleDead(a)),
		);
		return [
			...this.withNativeSubagents(local, true),
			...this.remoteAgents(true).filter(
				(a) => includeGone || a.status !== "gone",
			),
		]
			.filter((a) => !caller || this.canDiscover(caller, a))
			.map((a) => this.view(a))
			.filter(
				(a) =>
					(allowGhostUnknown ||
						!(
							a.harness === "unknown" &&
							/^unknown:anon_/.test(a.id) &&
							!a.activity &&
							a.reach === "pull" &&
							!a.tags.some((t) => !isAutoTag(t))
						)) &&
					(exactAgentTarget !== null
						? a.id === exactAgentTarget || a.name === exactAgentTarget
						: matches(a, selector)),
			)
			.sort(
				(a, b) =>
					(a.project ?? "").localeCompare(b.project ?? "") ||
					a.name.localeCompare(b.name),
			);
	}

	private visibleTargets(
		sender: Agent,
		includeSubagents: boolean,
		includeRemote: boolean,
	): Agent[] {
		const pool = [
			...this.live(includeSubagents),
			...(includeRemote ? this.remoteAgents(includeSubagents) : []),
		];
		return pool.filter(
			(a) =>
				a.id !== sender.id &&
				this.canDiscover(sender, a) &&
				a.status !== "gone",
		);
	}

	resolveAgentAddress(target: string, sender: Agent): Agent[] {
		const pool = this.visibleTargets(sender, true, !!this.pool);
		const byId = pool.find((a) => a.id === target);
		return byId
			? [byId]
			: this.byName(
					target,
					pool.filter((a) => a.name === target),
					sender,
				);
	}

	resolveTargets(to: string, sender: Agent, includeRemote = false): Agent[] {
		const selector = parseSelector(to);
		const targets = this.visibleTargets(
			sender,
			selector.kind !== "all",
			includeRemote,
		).filter((a) => matches(this.view(a), selector));
		return selector.kind === "name"
			? this.byName(selector.value, targets, sender)
			: targets;
	}

	resolvePool(to: string, sender: Agent): Agent[] {
		return this.resolveTargets(to, sender, !!this.pool);
	}

	localWaitId(to: string) {
		const addr = splitAddress(to);
		return addr && addr.machineId === this.store.machineId()
			? addr.localId
			: to;
	}

	private freshRemoteStatus(machineId: string) {
		return (
			this.pool?.hasFreshStatus?.(machineId) ??
			this.pool?.machine(machineId)?.link === "tailnet"
		);
	}

	resolveWaitTargets(to: string, sender: Agent): Agent[] {
		const selector = parseSelector(to);
		if (
			selector.kind === "name" &&
			selector.value === to &&
			!to.endsWith("*") &&
			splitSubagentId(to)
		) {
			const address = splitAddress(to);
			const remote = address && address.machineId !== this.store.machineId();
			if (remote && !this.freshRemoteStatus(address.machineId)) return [];
			const id = remote ? to : (address?.localId ?? to);
			const child = remote
				? this.pool?.observedSubagent?.(id)
				: this.observedSubagent(id);
			return child && child.id !== sender.id && this.canDiscover(sender, child)
				? [child]
				: [];
		}

		const direct = this.resolvePool(to, sender);
		if (selector.kind === "all")
			return direct.filter(
				(a) => !isRemote(a) || this.freshRemoteStatus(a.meta.machineId!),
			);
		const observed = [
			...this.observedSubagents(),
			...(this.pool?.observedSubagents?.() ?? []),
		];
		const targets = new Map(
			observed
				.filter(
					(a) =>
						a.id !== sender.id &&
						this.canDiscover(sender, a) &&
						(a.status !== "gone" || to === a.id) &&
						matches(a, selector),
				)
				.map((a) => [a.id, a]),
		);
		for (const agent of direct)
			if (!splitSubagentId(agent.id)) targets.set(agent.id, agent);
		const reachable = [...targets.values()].filter(
			(a) => !isRemote(a) || this.freshRemoteStatus(a.meta.machineId!),
		);
		return selector.kind === "name"
			? this.byName(selector.value, reachable, sender)
			: reachable;
	}

	private byName(value: string, targets: Agent[], sender: Agent): Agent[] {
		const owner = this.store.nameOwner(value);
		if (owner && !targets.some((a) => a.id === owner && a.name === value))
			return [];
		const exact = targets.filter((a) => a.name === value || a.id === value);
		if (exact.length === 1) return exact;
		if (exact.length === 0) {
			const former = this.byFormerName(value);
			if (former && former.id !== sender.id) return [former];
		}
		return targets;
	}

	private baseAgent(
		overrides: Partial<Agent> &
			Pick<Agent, "id" | "name" | "harness" | "machine">,
	): Agent {
		const now = Date.now();
		return {
			sessionId: null,
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			tags: [`harness:${overrides.harness}`],
			status: "idle",
			model: null,
			activity: null,
			inbound: "accept",
			registered: false,
			reach: "pull",
			lastSeen: now,
			createdAt: now,
			meta: {},
			...overrides,
		};
	}

	operator(): Agent {
		return (
			this.agents.get(OPERATOR_ID) ??
			this.baseAgent({
				id: OPERATOR_ID,
				name: "operator",
				harness: "cli",
				machine: this.machine,
				activity: "the human at the terminal",
			})
		);
	}

	senderOf(msg: { fromId: string; fromName: string }): Agent {
		return (
			this.from(msg.fromId, msg.fromName) ?? {
				...this.operator(),
				id: msg.fromId,
				name: msg.fromName,
				harness: storedSenderHarness(msg.fromId),
				tags: [],
				status: "gone",
				activity: null,
				meta: {},
			}
		);
	}

	messageFor<T extends Message>(
		message: T,
		recipient: Agent,
		sender = this.senderOf(message),
	): T {
		if (!this.sharedActor(recipient)) return message;
		if (message.fromId === recipient.id) {
			if (message.replyTo) {
				const destination = this.from(stripAgentPrefix(message.to));
				if (
					!destination ||
					(!this.isShared(destination) && destination.harness !== "user")
				)
					return { ...message, to: `reply:${message.replyTo}` };
			}
			return message;
		}
		if (
			this.isShared(sender) ||
			sender.harness === "user" ||
			sender.id === OPERATOR_ID
		)
			return { ...message, to: recipient.id };
		return {
			...message,
			to: recipient.id,
			fromId: `reply:${message.id}`,
			fromName: "Personal agent",
		};
	}

	deliveredTo(
		message: Message,
		recipient: Agent,
		sender = this.senderOf(message),
	) {
		const view = this.messageFor(message, recipient, sender);
		return delivered(view, view.fromId === message.fromId ? sender : undefined);
	}

	private setUser(
		id: string,
		node: string,
		meta: Record<string, string>,
	): Agent {
		const agent = this.baseAgent({
			id,
			name: "user",
			harness: "user",
			machine: node,
			activity: `your human operator via Pulsar (${node})`,
			createdAt: this.users.get(id)?.createdAt ?? Date.now(),
			meta,
		});
		this.users.set(id, agent);
		this.userAgents.add(agent);
		return agent;
	}

	user(login: string, node: string, verified = false, name?: string): Agent {
		return this.setUser(`${USER_PREFIX}${login}`, node, {
			operatorName: operatorName(name, login),
			...(verified ? { verified: "1" } : {}),
		});
	}

	human(id: string): Agent | null {
		if (id === OPERATOR_ID) return this.operator();
		if (!id.startsWith(USER_PREFIX)) return null;
		return (
			this.users.get(id) ?? this.user(id.slice(USER_PREFIX.length), "unknown")
		);
	}

	isUserSender(agent: Agent): boolean {
		return this.userFraming(agent) === "verified";
	}

	userFraming(agent: Agent): "verified" | "unverified" | null {
		if (!this.userAgents.has(agent)) return null;
		return agent.meta.verified === "1" ? "verified" : "unverified";
	}

	private verifiedMessages = new Set<string>();

	noteMessageFraming(messageId: string, sender: Agent) {
		if (this.userFraming(sender) !== "verified") return;
		this.verifiedMessages.add(messageId);
		if (this.verifiedMessages.size > 20_000) {
			const oldest = this.verifiedMessages.values().next().value;
			if (oldest !== undefined) this.verifiedMessages.delete(oldest);
		}
	}

	unverifyMessage(messageId: string) {
		this.verifiedMessages.delete(messageId);
	}

	operatorNameOf(sender: Agent): string {
		const login = sender.id.startsWith(USER_PREFIX)
			? sender.id.slice(USER_PREFIX.length)
			: sender.id;
		return operatorName(sender.meta.operatorName, login);
	}

	messageFraming(
		messageId: string,
		sender: Agent,
	): "verified" | "unverified" | null {
		const now = this.userFraming(sender);
		if (now === null) return now;
		return this.verifiedMessages.has(messageId) ? "verified" : "unverified";
	}

	from(id: string, fromName = "unknown"): Agent | undefined {
		const local =
			(isLocalSubagentId(id) ? this.find(id) : this.agents.get(id)) ??
			this.human(id);
		if (local) return local;
		const parts = splitAddress(id);
		if (!parts || !this.pool) return undefined;
		if (parts.localId.startsWith(USER_PREFIX)) {
			const machine = this.pool.machine(parts.machineId);
			if (!machine) return undefined;
			const seen = this.users.get(id);
			if (seen) return seen;
			return this.remoteUser(
				parts.machineId,
				parts.localId.slice(USER_PREFIX.length),
				this.users.get(id)?.machine ?? machine.name,
			);
		}
		return this.find(id) ?? this.pool.sender(id, fromName) ?? undefined;
	}

	remoteUser(machineId: string, login: string, node: string): Agent {
		const localId = `${USER_PREFIX}${login}`;
		return this.setUser(`${machineId}/${localId}`, node, {
			machineId,
			localId,
		});
	}

	self(caller: Caller): Agent {
		const id = agentIdOf(caller.principal);
		const agent = id ? this.agents.get(id) : undefined;
		if (!agent) fail("not_registered", "this connection has not said hello");
		return agent;
	}

	sender(caller: Caller): Agent {
		if (agentIdOf(caller.principal)) return this.self(caller);
		return this.operator();
	}

	checkClaim(caller: Caller, reg: Registration) {
		if ((reg.role !== "mcp" && reg.role !== "wake") || !reg.sessionId) return;
		const id = this.agentId(reg.harness, reg.sessionId, reg.pid);
		if (
			this.sessions
				.forAgent(id)
				.some((c) => c !== caller && this.sessions.role(c) === reg.role)
		)
			fail(
				reg.role === "wake" ? "native_wake_bound" : "session_claimed",
				`${id} is already served by another connection`,
			);
	}

	detach(caller: Caller, role: Registration["role"] | null) {
		const id = agentIdOf(caller.principal);
		if (!id || role === "cli") return;
		const agent = this.agents.get(id);
		if (!agent) return;
		if (this.sessions.forAgent(agent.id).length === 0) {
			agent.registered = false;
			if (isLocalSubagentId(id)) this.markGone(agent);
			else if (!this.settleDead(agent)) void this.reconcileLiveness();
		}
		const previousReach = agent.reach;
		agent.reach = this.reachOf(agent);
		if (
			agent.reach !== previousReach &&
			agent.status !== "gone" &&
			!this.closed
		)
			this.events.emit("agent", { action: "update", agent: toPublic(agent) });
	}

	markHandedOff(source: Agent, toId: string) {
		if (isRemote(source)) return;
		source.meta.handedOffTo = toId;
		source.meta.handedOffAt = String(Date.now());
		if (!source.tags.includes("handed-off")) source.tags.push("handed-off");
		this.emitAgent(source, "update", true);
	}

	setIdentity(me: Agent, p: SetIdentityInput) {
		if (typeof p.name === "string" && p.name.trim()) me.meta.nameFrom = "self";
		if (typeof p.name === "string" && p.name.trim()) {
			const name = this.uniqueName(slug(p.name.trim()) || me.name, me.id);
			if (name !== me.name && me.status !== "gone")
				this.rememberName(me.name, me.id);
			me.name = name;
		}
		const add = (Array.isArray(p.tagsAdd) ? p.tagsAdd : [])
			.map(String)
			.map((t) => t.trim())
			.filter((t) => t && !reservedTag(t));
		const remove = new Set(
			(Array.isArray(p.tagsRemove) ? p.tagsRemove : [])
				.map(String)
				.filter((t) => !reservedTag(t)),
		);
		me.tags = [...new Set([...me.tags.filter((t) => !remove.has(t)), ...add])];
		if (typeof p.cwd === "string" && p.cwd.startsWith("/")) {
			const cwd = p.cwd;
			me.cwd = cwd;
			const cached = cachedGitInfo(cwd);
			if (cached) this.applyGit(me, cached);
			void gitInfoAsync(cwd, { lane: "user" }).then((git) => {
				const now = this.agents.get(me.id);
				if (now?.cwd === cwd && now.status !== "gone") this.applyGit(now, git);
			});
		}
		const activity = typeof p.activity === "string" ? p.activity : p.summary;
		if (typeof activity === "string")
			me.activity = activity.slice(0, 500) || null;
		if (typeof p.model === "string" && p.model.trim()) {
			me.model = p.model.trim().slice(0, 120);
			this.finishTags(me);
		}
		if (
			p.inbound === "accept" ||
			p.inbound === "replies" ||
			p.inbound === "hold" ||
			p.inbound === "refuse"
		) {
			const before = me.inbound;
			me.inbound = p.inbound as InboundPolicy;
			if (
				before !== me.inbound &&
				before !== "accept" &&
				(me.inbound === "accept" || me.inbound === "replies")
			)
				this.onRelease(me);
		}
		this.store.saveIdentity(
			me.id,
			{
				name: me.meta.nameFrom === "self" ? me.name : null,
				tags: me.tags.filter(
					(t) =>
						!isAutoTag(t) &&
						t !== `pr:${me.meta.autoPr}` &&
						t !== `issue:${me.meta.autoIssue}`,
				),
				activity: me.activity,
				inbound: me.inbound,
			},
			Date.now(),
		);
		this.emitAgent(me);
		return { agent: toPublic(me) };
	}

	setStatus(agent: Agent, status: AgentStatus) {
		if (agent.status === "gone") return;
		if (isLocalSubagentId(agent.id)) this.childReportsStatus.add(agent);
		const was = agent.status;
		agent.lastSeen = Date.now();
		if (this.settling(agent, status, agent.lastSeen)) return;
		agent.status = status;
		this.noteStatus(agent, was);
		this.bumpVersion();
		if (status === "idle" && was !== "idle") this.waiters.resolveIdle(agent);
	}

	applyLiveStatus(
		agent: Agent,
		status: "busy" | "idle" | "unknown",
		since: number,
		immediate = false,
	) {
		if (this.agents.get(agent.id) !== agent || agent.status === "gone") return;
		if ((this.nativeTurnStatus.get(agent)?.at ?? 0) > since) return;
		const at = Math.min(since, Date.now());
		if (this.settling(agent, status, at, immediate)) return;
		const was = agent.status;
		if (was === status) {
			if (at > this.statusSince(agent)) {
				this.statusAt.set(agent.id, at);
				this.emitAgent(agent);
			}
			return;
		}
		agent.status = status;
		if (was === "unknown") {
			this.statusAt.set(agent.id, at);
			if (status === "busy") this.emitStatus(agent, was, at);
		} else this.noteStatus(agent, was, at);
		if (status === "idle") this.waiters.resolveIdle(agent);
		this.emitAgent(agent);
	}
}

const shown = (s: AgentStatus | undefined) => (s === "unknown" ? "idle" : s);

function idleSettleDefault(): number {
	const env = Number(process.env.PULSAR_IDLE_SETTLE_MS);
	return Number.isFinite(env) && env >= 0 && process.env.PULSAR_IDLE_SETTLE_MS
		? env
		: 4000;
}

function traceStatus(line: string) {
	if (process.env.PULSAR_DEBUG_STATUS === "1") daemonLog(`status: ${line}`);
}

const TURN_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TURN_PREFIX = "claude-turn:";

interface TurnStop {
	prompt: string;
	pid: number;
	birth: string;
	expires: number;
	state: "active" | "pending" | "stopped";
}

async function nativeBirth(pid: number, sessionId: string) {
	const [record, birth] = await Promise.all([
		readClaudeSession(pid),
		processStart(pid, "user"),
	]);
	return record?.pid === pid && record.sessionId === sessionId ? birth : null;
}

export class ClaudeTurnStops {
	private readonly turns = new Map<string, TurnStop>();
	private readonly verified = new WeakSet<TurnStop>();
	private readonly verifying = new WeakSet<TurnStop>();
	private readonly store: Store;
	private readonly closed: () => boolean;

	constructor(store: Store, closed: () => boolean) {
		this.store = store;
		this.closed = closed;
		for (const row of store.all(
			"SELECT key, value FROM meta WHERE key GLOB 'claude-turn:*'",
		)) {
			try {
				const t = JSON.parse(String(row.value)) as TurnStop;
				if (
					TURN_UUID.test(t.prompt) &&
					Number.isSafeInteger(t.pid) &&
					t.pid > 0 &&
					typeof t.birth === "string" &&
					t.birth &&
					t.expires > Date.now() &&
					["active", "pending", "stopped"].includes(t.state) &&
					this.turns.size < 2000
				) {
					this.turns.set(String(row.key).slice(TURN_PREFIX.length), t);
					continue;
				}
			} catch {}
			store.metaDelete(String(row.key));
		}
	}

	private save(id: string, turn: TurnStop, state = turn.state) {
		this.store.metaSet(TURN_PREFIX + id, JSON.stringify({ ...turn, state }));
		turn.state = state;
		this.turns.set(id, turn);
	}

	forget(id: string) {
		if (!this.turns.delete(id)) return;
		this.store.metaDelete(TURN_PREFIX + id);
	}

	async recover(agent: Agent) {
		const turn = this.turns.get(agent.id);
		if (
			!turn ||
			!agent.sessionId ||
			turn.pid !== agent.pid ||
			this.verified.has(turn) ||
			this.verifying.has(turn)
		)
			return false;
		this.verifying.add(turn);
		try {
			const birth = await nativeBirth(turn.pid, agent.sessionId);
			if (this.closed() || this.turns.get(agent.id) !== turn || !birth)
				return false;
			if (turn.birth !== birth || turn.expires <= Date.now()) {
				this.forget(agent.id);
				return false;
			}
			this.verified.add(turn);
			return true;
		} finally {
			this.verifying.delete(turn);
		}
	}

	can(agent: Agent) {
		const t = this.turns.get(agent.id);
		return (
			!!t &&
			this.verified.has(t) &&
			t.state !== "stopped" &&
			t.pid === agent.pid &&
			t.expires > Date.now() &&
			agent.harness === "claude" &&
			!agent.meta.subagentOf &&
			agent.meta.acp !== "1" &&
			agent.status !== "idle" &&
			agent.status !== "gone"
		);
	}

	async request(agent: Agent): Promise<InterruptOutcome> {
		const turn = this.turns.get(agent.id);
		if (
			!turn ||
			!this.can(agent) ||
			!agent.sessionId ||
			(await nativeBirth(turn.pid, agent.sessionId)) !== turn.birth ||
			this.closed() ||
			this.turns.get(agent.id) !== turn ||
			!this.can(agent)
		)
			return { result: "not-running", via: "claude-hook" };
		this.save(agent.id, turn, "pending");
		return {
			result: "pending",
			via: "claude-hook",
			detail: "Stop requested at the next Claude tool boundary.",
		};
	}

	async observe(agent: Agent | undefined, input: Record<string, unknown>) {
		const { sessionId, pid, prompt, event } = input;
		if (
			agent?.harness !== "claude" ||
			agent.meta.acp === "1" ||
			agent.meta.subagentOf ||
			agent.status === "gone" ||
			typeof sessionId !== "string" ||
			agent.sessionId !== sessionId ||
			typeof pid !== "number" ||
			pid !== agent.pid ||
			typeof prompt !== "string" ||
			!TURN_UUID.test(prompt)
		)
			return false;
		const turn = this.turns.get(agent.id);
		const starting = event === "UserPromptSubmit";
		const ending = event === "Stop" || event === "StopFailure";
		const boundary = event === "PreToolUse" || event === "PostToolUse";
		if (
			!starting &&
			(turn?.pid !== pid || turn.prompt !== prompt || !(ending || boundary))
		)
			return false;
		const mode =
			typeof input.permissionMode === "string" &&
			claudeModes.has(input.permissionMode)
				? input.permissionMode
				: undefined;
		// This tool call cannot stop the turn or change its mode, so do not make
		// Claude wait for the process check.
		if (
			boundary &&
			turn?.state === "active" &&
			(!mode || mode === agent.meta.claudeTurnMode)
		)
			return false;
		const birth = await nativeBirth(pid, sessionId);
		if (!birth || this.closed() || this.turns.get(agent.id) !== turn)
			return false;
		if (starting) {
			if (mode) agent.meta.claudeTurnMode = mode;
			else delete agent.meta.claudeTurnMode;
			if (turn?.prompt === prompt && turn.pid === pid && turn.birth === birth) {
				this.verified.add(turn);
				return false;
			}
			if (this.turns.size >= 2000 && !turn) {
				const old = [...this.turns].find(
					([, s]) => s.expires <= Date.now() || s.state === "active",
				);
				if (!old) return false;
				this.forget(old[0]);
			}
			const next: TurnStop = {
				pid,
				birth,
				prompt,
				state: "active",
				expires: Date.now() + 86_400_000,
			};
			this.save(agent.id, next);
			this.verified.add(next);
		} else if (turn && turn.birth === birth && turn.expires > Date.now()) {
			if (ending) {
				delete agent.meta.claudeTurnMode;
				this.forget(agent.id);
			} else {
				if (mode) agent.meta.claudeTurnMode = mode;
				if (turn.state === "active") return false;
				if (turn.state !== "stopped") this.save(agent.id, turn, "stopped");
				return true;
			}
		}
		return false;
	}
}

const FOREIGN_MS = 30_000;
/** Answers by parent chains and socket, oldest first. */
const foreignCache = new Map<string, { at: number; foreign: Set<number> }>();

async function foreignDiscoveryPids(pids: number[], socket: string) {
	const foreign = new Set<number>();
	if (!pids.length || process.platform === "win32") return foreign;
	const snapshot = await exec("ps", ["-axo", "pid=,ppid="], {
		timeoutMs: 2500,
		maxBuffer: 2 * 1024 * 1024,
	});
	if (!snapshot.ok) return foreign;
	const table = new Map<number, number>();
	for (const line of snapshot.stdout.split("\n")) {
		const pair = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
		if (pair) table.set(Number(pair[1]), Number(pair[2]));
	}
	const chains = new Map<number, number[]>();
	const ancestors = new Set<number>();
	for (const pid of pids) {
		const parents: number[] = [];
		for (let p = pid; p > 1 && !parents.includes(p) && parents.length < 32; ) {
			parents.push(p);
			ancestors.add(p);
			p = table.get(p) ?? 0;
		}
		chains.set(pid, parents);
	}
	if (!ancestors.size || ancestors.size > 512) return foreign;
	const own = await lstat(socket).catch(() => null);
	if (!own?.isSocket()) return foreign;
	// A scan asks every few seconds about the same processes. A new process, or
	// one whose daemon stopped, has a different chain and is read at once.
	// A daemon that starts or stops inside a process that lives on is seen when
	// the answer expires.
	const key = JSON.stringify([own.dev, own.ino, [...chains.values()].sort()]);
	const known = foreignCache.get(key);
	if (known && Math.abs(Date.now() - known.at) < FOREIGN_MS)
		return new Set(known.foreign);
	const sockets = await execLsof(
		["-nP", "-w", "-a", "-p", [...ancestors].join(","), "-U", "-Fpn"],
		{ timeoutMs: 2500, maxBuffer: 512 * 1024 },
	);
	if (
		sockets.overflow ||
		sockets.timedOut ||
		(!sockets.ok && sockets.code !== 1)
	)
		return foreign;
	const owners = new Map<number, boolean>();
	let certain = true;
	let holder = 0;
	for (const field of sockets.stdout.split("\n")) {
		if (field.startsWith("p")) {
			holder = Number(field.slice(1));
			continue;
		}
		if (!ancestors.has(holder) || !field.startsWith("n/")) continue;
		const path = field.slice(1).replace(/ type=STREAM(?: \(LISTEN\))?$/, "");
		const name = basename(path);
		if (
			path !== socket &&
			name !== "bus.sock" &&
			!(
				basename(dirname(path)) === `pulsar-${process.getuid?.()}` &&
				/^[0-9a-f]{16}\.sock$/.test(name)
			)
		)
			continue;
		const lock = `${path}.lock`;
		try {
			const st = await lstat(lock);
			if (
				!st.isFile() ||
				st.uid !== process.getuid?.() ||
				st.mode & 0o077 ||
				st.size > 128
			)
				continue;
			const [pid, start] = (await readFile(lock, "utf8")).trimEnd().split("\n");
			if (!start || Number(pid) !== holder) continue;
			const actual = await processStart(holder, "background");
			if (actual !== start) {
				if (!actual) certain = false;
				continue;
			}
			const current = await lstat(path);
			if (current.isSocket())
				owners.set(
					holder,
					owners.get(holder) === true ||
						(current.ino === own.ino && current.dev === own.dev),
				);
		} catch {
			certain = false;
		}
	}
	for (const [pid, parents] of chains) {
		const owner = parents.find((p) => owners.has(p));
		if (owner !== undefined && owners.get(owner) === false) foreign.add(pid);
	}
	if (!certain) return foreign;
	foreignCache.delete(key);
	foreignCache.set(key, { at: Date.now(), foreign: new Set(foreign) });
	for (const old of foreignCache.keys()) {
		if (foreignCache.size <= 16) break;
		foreignCache.delete(old);
	}
	return foreign;
}
