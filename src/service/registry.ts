import { basename } from "node:path";
import { RESERVED_ADDRESS_NAMES, stripAgentPrefix } from "../address.ts";
import { cachedGitInfo, type GitInfo, gitInfoAsync, slug } from "../git.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityMcpHost,
} from "../harnesses/antigravity-ident.ts";
import { attachedDriver, DRIVERS, pushFor } from "../harnesses/index.ts";
import {
	harnessNameOf,
	NAME_KEY,
	NAME_SOURCE_KEY,
	type NameSource,
	pulsarNameFor,
} from "../harnesses/names.ts";
import type {
	HarnessDriver,
	Scanned,
	TerminalCommandWait,
} from "../harnesses/types.ts";
import type { NeedsYou } from "../http/wire.ts";
import { neutralizeHumanTag, operatorName } from "../human-tag.ts";
import { daemonLog, debugLog } from "../log.ts";
import { freshProcessSnapshot, pidAlive } from "../processes.ts";
import { prFromRefs, prFromText, repoOf } from "../prs.ts";
import { RpcError } from "../rpc.ts";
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
import { ClaudeTurnStops } from "./claude-turn-stops.ts";
import { foreignDiscoveryPids } from "./discovery-scope.ts";
import type { EventBus } from "./events.ts";
import { LIMITS } from "./limits.ts";
import { NativeHookProofs } from "./native-hook-proofs.ts";
import {
	isAddress,
	isLocalSubagentId,
	isRemote,
	type PoolView,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import type { Sessions } from "./sessions.ts";
import { delivered, newId, storedSenderHarness, toPublic } from "./util.ts";
import type { Waiters } from "./waiters.ts";

const RESERVED_NAMES = RESERVED_ADDRESS_NAMES;

/** How long a renamed agent still answers to its former name. */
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

/** Git info for each distinct folder, looked up concurrently (the exec lane bounds it). */
async function gitFor(
	cwds: Array<string | null>,
): Promise<Map<string, GitInfo>> {
	const unique = [...new Set(cwds.filter((c): c is string => !!c))];
	const infos = await Promise.all(unique.map((c) => gitInfoAsync(c)));
	return new Map(unique.map((c, i) => [c, infos[i]!]));
}

/** Sender ids of the pool owner: `user:<login>`. */
export const USER_PREFIX = "user:";

/** The virtual tag every agent that needs the user carries in selectors and views. */
const NEEDS_YOU_TAG = "needs:you";

/** Tags pulsar owns: an agent can neither claim nor drop them. */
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

/** Scans in a row that may miss a terminal wait before it is cleared. */
const UNCONFIRMED_TERMINAL_SCANS = 2;

/**
 * Live presence: every agent on this machine, kept in memory because it is
 * only true while the daemon runs. Scans, git/PR/model refreshes and the
 * sweep keep it current.
 */
export class Registry {
	readonly claudeTurnStops: ClaudeTurnStops;
	private agents = new Map<string, Agent>();
	/** Each folder's repo web page, as the last `refreshPrs` read it (null: none). */
	private repoUrls = new Map<string, string | null>();
	/** Pool-owner senders seen this run, by id. */
	private users = new Map<string, Agent>();
	/** Optional version of sharing state (for cached `view()` outputs). */
	sharedVersion: () => number = () => 0;
	private viewCache = new WeakMap<Agent, { key: string; pub: PublicAgent }>();
	/** Agents waiting on the user; empty until approvals exist. */
	private needs = new Map<string, NeedsYou>();
	/** The terminal wait each agent's last scan saw (applyTerminalWait). */
	private terminalSeen = new Map<string, string | TerminalCommandWait>();
	/** Scans in a row that could not confirm an agent's terminal wait. */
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
	private readonly activity = new WeakMap<
		Agent,
		{ label: string; resumeKey: string | undefined }
	>();
	/** Monotonic version bumped on every agent, status, tag, or attention change. */
	private _version = 1;
	private bumpVersion() {
		this._version++;
	}

	/** Combined cache version across local registry, sessions, sharing, store, and federation pool. */
	get stateVersion(): string {
		return `${this._version}:${this.sessions.version}:${this.sharedVersion()}:${this.pool?.version?.() ?? 0}`;
	}

	/** Set when the service stops: a scan or refresh still in flight changes nothing. */
	closed = false;
	/** This machine's name; every agent carries it and the `machine:` tag. */
	machine: string;
	/** Set by the service: pushes held messages once an agent accepts again. */
	onRelease: (agent: Agent) => void = () => {};
	/** Set by the service: an agent's session ended (tracked messages wait for it). */
	onGone?: (agent: Agent) => void;
	onSessionClosed?: (agent: Agent) => void;
	/** Set by the service: a scan discovered an agent, its return, or a new wake route. */
	onBack?: (agent: Agent) => void;
	onNativeHookChange?: (agent: Agent) => void;
	/** The rest of the pool (federation); null on a node with no pool links. */
	pool: PoolView | null = null;
	/** Remote agents with display names, rebuilt when the pool or local names change. */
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
					this.bumpVersion();
					this.events.emit("agent", {
						action: "update",
						agent: this.view(agent),
					});
					this.onNativeHookChange?.(agent);
				}
			},
			() => this.closed,
		);
	}

	get(id: string): Agent | undefined {
		return this.agents.get(id);
	}

	/** Child status for waits, independent of delivery or presence. */
	observedSubagents: () => Agent[] = () => [];
	readonly childReportsStatus = new WeakSet<Agent>();
	hasNativePiChildren: (parent: Agent) => boolean = () => false;
	observedSubagent: (id: string) => Agent | undefined = () => undefined;
	/** Set by the service to include native addressed child sessions without adding presence. */
	discoveredSubagents: () => Agent[] = () => [];
	discoveredSubagent: (id: string) => Agent | undefined = () => undefined;
	onAttentionChange: (id: string) => void = () => {};
	approvalSubagent: (id: string) => Agent | undefined = () => undefined;
	nativeSubagentAliases: () => Set<string> = () => new Set();
	nativeSubagentTarget: (id: string) => Agent | undefined = () => undefined;

	/** A verified child has its own mailbox and connection, outside the top-level tree. */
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

	/** Native child MCP bindings own an inbox even when the harness cannot inject. */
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

	/**
	 * A local agent by id, or any pool agent by pool address (this machine's
	 * own addresses resolve to the local agent).
	 */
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

	/** A delivery's legacy standalone ID and canonical child address denote one session. */
	legacySubagentTarget(id: string): Agent | undefined {
		const a = splitAddress(id);
		return this.nativeSubagentTarget(
			a?.machineId === this.store.machineId() ? a.localId : id,
		);
	}

	/** An obsolete standalone child ID cannot bypass an unavailable child route. */
	deliveryAgent(id: string): Agent | undefined {
		const address = splitAddress(id);
		const local =
			address?.machineId === this.store.machineId() ? address.localId : id;
		if (this.nativeSubagentAliases().has(local))
			return this.nativeSubagentTarget(local);
		return this.find(id);
	}

	/**
	 * Agents on other machines, as `PoolView` holds them, with `@machine`
	 * added to a name another agent in the pool also has (a local agent
	 * keeps its name).
	 */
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
		this.agents.delete(id);
		this.statusAt.delete(id);
		this.terminalSeen.delete(id);
		this.terminalUnconfirmed.delete(id);
		this.cancelIdle(id);
		this.clearNeedsYou(id);
		this.bumpVersion();
	}

	/**
	 * How long a reported idle must hold before it shows; busy shows at once.
	 * A turn that pauses between steps (or a status source that flaps) never
	 * reads as idle. PULSAR_IDLE_SETTLE_MS overrides it (tests use 0).
	 */
	idleSettleMs = idleSettleDefault();

	/** Idle reported after busy, not shown yet: since when, and what to show. */
	private heldIdle = new Map<
		string,
		{ at: number; status: AgentStatus; timer: ReturnType<typeof setTimeout> }
	>();

	/**
	 * Holds an idle (or unknown) reading for a busy agent until it has lasted
	 * `idleSettleMs` from `at`. True while held (the agent stays busy); false
	 * when it should apply now. A repeated reading keeps the first time.
	 */
	private holdIdle(agent: Agent, status: AgentStatus, at: number): boolean {
		const settle = this.idleSettleMs;
		if (agent.status !== "busy" || settle <= 0 || this.closed) {
			this.cancelIdle(agent.id);
			return false;
		}
		const held = this.heldIdle.get(agent.id);
		if (held) {
			held.status = status;
			return true;
		}
		const left = settle - (Date.now() - at);
		if (left <= 0) return false;
		const timer = setTimeout(() => this.showIdle(agent.id), left);
		timer.unref?.();
		this.heldIdle.set(agent.id, { at, status, timer });
		traceStatus(`${agent.id} idle held (${left} ms)`);
		return true;
	}

	/** Drops a held idle: the agent is busy again (or gone). */
	private cancelIdle(id: string) {
		const held = this.heldIdle.get(id);
		if (!held) return;
		clearTimeout(held.timer);
		this.heldIdle.delete(id);
		traceStatus(`${id} idle dropped`);
	}

	/** A held idle lasted: shown now, dated from when the agent went idle. */
	private showIdle(id: string) {
		const held = this.heldIdle.get(id);
		if (!held) return;
		this.cancelIdle(id);
		const agent = this.agents.get(id);
		if (agent?.status !== "busy" || this.closed) return;
		agent.status = held.status;
		this.noteStatus(agent, "busy", held.at);
		this.bumpVersion();
		traceStatus(`${id} -> ${held.status} (since ${held.at})`);
		this.waiters.resolveIdle(agent);
		this.events.emit("agent", { action: "update", agent: toPublic(agent) });
	}

	/** Shows every held idle whose settle time passed (a row built before its timer ran). */
	settleIdle(now = Date.now()) {
		for (const [id, held] of [...this.heldIdle])
			if (now - held.at >= this.idleSettleMs) this.showIdle(id);
	}

	/** Stops the settle timers (the service stopped). */
	clearHeld() {
		for (const id of [...this.heldIdle.keys()]) this.cancelIdle(id);
	}

	/** When each local agent's status last changed (ms); `unknown` counts as idle. */
	private statusAt = new Map<string, number>();

	private noteStatus(
		agent: Agent,
		was: AgentStatus | undefined,
		at = Date.now(),
	) {
		if (shown(was) === shown(agent.status)) return;
		this.statusAt.set(agent.id, at);
		if (was !== undefined) this.emitStatus(agent, was, at);
	}

	/** Announces a status change (`agent:status`); see ServiceEvents. */
	private emitStatus(agent: Agent, from: AgentStatus, at: number) {
		this.events.emit("agent:status", {
			agentId: agent.id,
			from,
			to: agent.status,
			at,
		});
	}

	/** When a local agent's status last changed: true even when no view was built in between. */
	statusSince(agent: Agent): number {
		return this.statusAt.get(agent.id) ?? agent.createdAt;
	}

	/**
	 * Marks (or, with null, clears) an agent as waiting on the user. The hook
	 * later phases call when an approval is pending or an agent asked the user.
	 * Announced at once as an `attention` event.
	 */
	setNeedsYou(agentId: string, needs: Omit<NeedsYou, "since"> | null) {
		if (!needs) return this.clearNeedsYou(agentId);
		// The operator isn't registered; a presence check from a terminal waits on it.
		if (
			!this.agents.has(agentId) &&
			agentId !== OPERATOR_ID &&
			!this.approvalSubagent(agentId)
		)
			return;
		const value: NeedsYou = { ...needs, since: Date.now() };
		this.needs.set(agentId, value);
		this.bumpVersion();
		this.events.emit("attention", { agentId, needsYou: value });
		this.onAttentionChange(agentId);
	}

	private clearNeedsYou(agentId: string) {
		if (!this.needs.delete(agentId)) return;
		this.bumpVersion();
		this.events.emit("attention", { agentId, needsYou: null });
		this.onAttentionChange(agentId);
	}

	needsYou(agentId: string): NeedsYou | null {
		if (isAddress(agentId)) return this.pool?.needsYou(agentId) ?? null;
		return this.needs.get(agentId) ?? null;
	}

	/** Agents that need the user, oldest first. */
	needingYou(): Agent[] {
		return [...this.needs.entries()]
			.sort((a, b) => a[1].since - b[1].since)
			.flatMap(([id]) => {
				// The operator waits on a presence check from a terminal.
				const agent =
					this.agents.get(id) ??
					this.approvalSubagent(id) ??
					(id === OPERATOR_ID ? this.operator() : undefined);
				return agent && agent.status !== "gone" ? [agent] : [];
			});
	}

	/** A verified invocation hook can accept input while the model is working. */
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
		if (!existed) {
			this.bumpVersion();
			this.events.emit("agent", {
				action: "update",
				agent: this.view(current),
			});
		}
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

	/** Only a verified hook writes this fallback. An empty probe may ask whether to verify. */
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
			this.applyLiveStatus(agent, signal, at);
	}

	/** A shared parent process is never a child Stop target. */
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

	/** A native OMP child's own extension has a session-bound control handler. */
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

	/**
	 * An agent as selectors and views see it: public fields plus the virtual
	 * `needs:you` tag while it waits on the user.
	 */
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
			pub.capabilities = {
				surface: acp ? "managed-acp" : "attached",
				...(agent.meta.host ? { host: agent.meta.host } : {}),
				inbox,
				steer: active && this.canSteer(agent),
				wake,
				...(relay && this.sessions.supports(relay, "wake-children")
					? { childWake: true }
					: {}),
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
							...(active &&
								extension &&
								agent.meta.acpControlsRevision && {
									controlsRevision: agent.meta.acpControlsRevision,
								}),
							resume: agent.meta.acpResume === "1",
							modes: active && extension && agent.meta.acpModes === "1",
							commands: active && extension && agent.meta.acpCommands === "1",
							skills: active && extension && agent.meta.acpSkills === "1",
							approvals: active && extension,
							questions: active && extension && agent.meta.acpQuestions === "1",
							// Uploads are delivered as local file paths in an ordinary prompt.
							attachments: active && extension,
							usage: agent.meta.acpUsage === "1",
						}
					: {}),
			};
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

	/** Give sessions time to reconnect or publish a title before releasing old claims. */
	private initialNamesUntil = Date.now() + FORMER_NAME_MS;

	uniqueName(wanted: string, selfId: string, provisional = false): string {
		// No agent name may look like the `[human operator]` tag.
		wanted = neutralizeHumanTag(wanted);
		// "operator" is the human at the terminal; no agent may take it.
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
		// Previous schemas only recorded the displayed name, including its numeric suffix.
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
		// The first scan can precede a title or self identity from the harness.
		// Keep its established name reserved until the provider reports a title.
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

	/** The pulsar name an agent's harness name (in meta) gives, or null. */
	private harnessNameFor(meta: Record<string, string>): string | null {
		return pulsarNameFor(meta);
	}

	/**
	 * True when a saved name is one the agent chose. Older daemons saved
	 * every name: a default (`<harness>@<project>`, which no chosen name can
	 * be: `set_identity` slugs away the `@`) or the harness name it had does
	 * not count.
	 */
	private savedSelfName(saved: string | null, fromHarness: string | null) {
		if (!saved || saved.includes("@")) return false;
		return !fromHarness || saved.replace(/-\d+$/, "") !== fromHarness;
	}

	/**
	 * Names agents had until a rename: a `to` that names nobody live resolves
	 * through them for `FORMER_NAME_MS`, so a send to the old name still lands.
	 */
	private formerNames = new Map<string, { id: string; until: number }>();

	private rememberName(name: string, id: string) {
		const now = Date.now();
		for (const [old, e] of this.formerNames)
			if (e.until <= now) this.formerNames.delete(old);
		this.formerNames.set(name, { id, until: now + FORMER_NAME_MS });
	}

	/** The live agent a former name points at, if still within its grace period. */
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

	/**
	 * A harness reported its session's name (the pi/omp extension, the Codex
	 * index): kept in meta, and the agent follows it unless it chose its own
	 * name. Announces a rename.
	 */
	applyHarnessName(agent: Agent, raw: string, source: NameSource) {
		if (this.agents.get(agent.id) !== agent) return;
		const text = raw.trim().slice(0, 200);
		const before = harnessNameOf(agent.meta)?.raw;
		if (!text) {
			// The session lost its name (pi/omp `/new`): back to the default.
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

	/** Renames a live agent: the old name stays an alias for a while; announced. */
	private rename(agent: Agent, name: string) {
		if (name === agent.name) return;
		if (agent.status !== "gone") this.rememberName(agent.name, agent.id);
		agent.name = name;
		this.bumpVersion();
		this.events.emit("agent", { action: "update", agent: toPublic(agent) });
	}

	/**
	 * A local agent id. Never contains `/`: an id with one is a pool address
	 * (`<machineId>/<localId>`), so a registration cannot pose as a remote
	 * agent or a remote user.
	 */
	agentId(harness: string, sessionId: string | null, pid: number | null) {
		const h = harness.replaceAll("/", "%2F");
		if (sessionId) return `${h}:${sessionId.replaceAll("/", "%2F")}`;
		if (pid) return `${h}:pid:${pid}`;
		return `${h}:${newId("anon")}`;
	}

	upsert(input: UpsertInput): Agent {
		// `user:<login>` is the pool owner's sender id; no session may take it.
		if (input.harness === "user")
			throw new RpcError("bad_request", "the harness name `user` is reserved");
		const id = this.agentId(input.harness, input.sessionId, input.pid);
		const now = Date.now();
		const existing = this.agents.get(id);
		const saved = existing ? null : this.store.loadIdentity(id);
		const selfTags =
			saved?.tags ?? existing?.tags.filter((t) => !isAutoTag(t)) ?? [];
		const tags = [...new Set([...input.tags, ...selfTags])];
		// Name precedence (docs/adapters.md, "Names"): a name the agent chose
		// (set_identity, PULSAR_NAME) > the harness's own session name, which it
		// follows through renames > `<harness>@<project>`.
		const meta = { ...(existing?.meta ?? {}), ...input.meta };
		if (
			existing &&
			!existing.sessionId &&
			existing.meta.resumeKey &&
			existing.meta.resumeKey !== meta.resumeKey
		)
			this.onSessionClosed?.(existing);
		const fromHarness = this.harnessNameFor(meta);
		const selfNamed =
			existing?.meta.nameFrom === "self" ||
			(!existing && this.savedSelfName(saved?.name ?? null, fromHarness));
		let name: string;
		let nameFrom: string;
		if (input.name) {
			name = this.uniqueName(input.name, id);
			nameFrom = "self";
		} else if (selfNamed) {
			name =
				existing && existing.status !== "gone"
					? existing.name
					: this.uniqueName(existing?.name ?? saved?.name ?? id, id);
			nameFrom = "self";
		} else if (fromHarness) {
			// Same harness name as before: keep the name (and its `-2` suffix).
			name =
				existing?.meta.nameFrom === "harness" &&
				existing.status !== "gone" &&
				harnessNameOf(existing.meta)?.raw === harnessNameOf(meta)?.raw
					? existing.name
					: this.uniqueName(fromHarness, id);
			nameFrom = "harness";
		} else if (existing && existing.status !== "gone") {
			name = existing.name;
			nameFrom = existing.meta.nameFrom ?? "pulsar";
		} else {
			name = this.uniqueName(
				this.defaultName(input.harness, input.project, input.cwd),
				id,
				true,
			);
			nameFrom = "pulsar";
		}
		if (existing && existing.status !== "gone" && existing.name !== name)
			this.rememberName(existing.name, id);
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
			status:
				input.status ??
				(existing && existing.status !== "gone" ? existing.status : "unknown"),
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
			previousStatus !== "gone" &&
			existing.meta.gen === agent.meta.gen &&
			existing.meta.resumeKey === agent.meta.resumeKey
		) {
			const fallback = this.activity.get(existing);
			if (fallback && existing.cwd === agent.cwd)
				this.activity.set(agent, fallback);
			// Hook proof follows the live process and session. Registrations can
			// report different spellings of its working directory.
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
		// A scan reading idle for a busy agent waits out the settle time.
		if (existing && !sameProcess && agent.harness === "antigravity")
			this.cancelIdle(id);
		else if (
			input.status !== undefined &&
			existing &&
			previousStatus === "busy"
		) {
			if (agent.status === "idle" || agent.status === "unknown") {
				if (this.holdIdle(existing, agent.status, now)) agent.status = "busy";
			} else this.cancelIdle(id);
		}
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
				) {
					this.bumpVersion();
					this.events.emit("agent", {
						action: "update",
						agent: toPublic(current),
					});
				}
			});
		this.noteStatus(agent, previousStatus);
		if (previousStatus !== "idle" && agent.status === "idle")
			this.waiters.resolveIdle(agent);
		// A registration notifies the service itself, once its connection is bound.
		if (
			!input.registered &&
			(!existing ||
				existing.status === "gone" ||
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

	/** Socket bound by this daemon. Direct service fixtures have no daemon scope. */
	discoverySocket?: string;

	/**
	 * Applies one scan. Git info for every folder is read first (async,
	 * cached), then the whole scan is applied in one synchronous step, so an
	 * agent is never named or tagged before its project is known.
	 */

	private async applyScan(
		found: Scanned[],
		harnesses: Set<string>,
		startedAt: number,
		tracksPid = false,
		partial = false,
	) {
		if (this.discoverySocket) {
			const foreign = await foreignDiscoveryPids(
				found
					.map((row) => row.pid ?? row.discoveryPid ?? 0)
					.filter((pid) => pid > 0),
				this.discoverySocket,
			);
			found = found.filter(
				(row) => !foreign.has(row.pid ?? row.discoveryPid ?? 0),
			);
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
			// An unreadable log cannot establish a conversation switch.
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
					// This scan cannot read the session's dialog: a terminal wait it
					// cannot confirm must not outlive the dialog.
					this.unconfirmedTerminalWait(prior);
					continue;
				}
			}
			const git = (s.cwd && gits.get(s.cwd)) || NO_GIT;
			const agent = this.upsert({
				harness: s.harness,
				sessionId: s.sessionId,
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
			if (s.waitingFor !== undefined)
				this.applyTerminalWait(agent, s.waitingFor);
		}
		// One process runs one session: a session of a scanned pid that the scan
		// no longer shows is one its process left (Claude's /resume, /clear),
		// still held by a pulsar connection made before the switch.
		const byPid = new Map<number, Agent | null>();
		if (tracksPid)
			for (const id of seen) {
				const a = this.agents.get(id);
				if (a?.pid) byPid.set(a.pid, byPid.has(a.pid) ? null : a);
			}
		// Sessions a scanner owns that vanished: gone, unless a pulsar connection
		// still serves them (an OpenCode session that finished its run is idle).
		// One that appeared while this scan ran is not judged by it.
		for (const agent of this.agents.values()) {
			// Native scanners enumerate host sessions; child lifecycle comes from the child adapter.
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
			const current = agent.pid ? byPid.get(agent.pid) : undefined;
			if (current === null) continue;
			if (partial && !current) {
				// A partial scan keeps the session, but not a wait it did not see.
				this.unconfirmedTerminalWait(agent);
				continue;
			}
			if (
				current &&
				agent.harness === "antigravity" &&
				agent.meta.processStart &&
				current.meta.processStart &&
				agent.meta.processStart !== current.meta.processStart
			) {
				// The OS reused the PID. Its new owner must never inherit live mail.
				if (!this.sessions.forAgent(agent.id).length) this.markGone(agent);
				continue;
			}
			if (current) {
				// A prompt still pending for that id (its approval card, its
				// needs-you) keeps it until answered; the next scan folds it in.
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
			} else if (this.sessions.forAgent(agent.id).length === 0)
				this.markGone(agent);
			else if (
				agent.status !== "idle" &&
				!this.holdIdle(agent, "idle", startedAt)
			) {
				const was = agent.status;
				agent.status = "idle";
				this.noteStatus(agent, was);
				this.waiters.resolveIdle(agent);
			}
		}
	}

	/**
	 * A scan that could not read the session's dialog (its log was unreadable,
	 * or a partial scan did not return it). One such scan keeps the terminal
	 * wait, so a dialog that is still open does not blink out; two in a row
	 * clear it (never a relayed prompt), so a wait cannot outlive its dialog
	 * on a working agent.
	 */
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

	/**
	 * A session waiting on a dialog in its own terminal shows as needs-you
	 * (reason `terminal`) until the dialog closes. A relayed prompt (reason
	 * `approval`, which the approvals service owns) or a question is left
	 * as it is; once it clears, the next scan shows the terminal wait if
	 * the dialog is still open (an approval that timed out in the app).
	 */
	private applyTerminalWait(agent: Agent, waitingFor: Scanned["waitingFor"]) {
		this.terminalUnconfirmed.delete(agent.id);
		const current = this.needs.get(agent.id);
		// A wait shows once two scans in a row saw it: a relayed prompt's hook
		// connects a moment after the dialog opens, and must not flash a
		// terminal card first.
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
		// The dialog is a prompt relayed under another id of the same process
		// (a hook's session id): that card already says so.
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

	/** Runs and applies one driver's scan; never throws. */
	async runScan(harness: string, scan: NonNullable<HarnessDriver["scan"]>) {
		const startedAt = Date.now();
		const pids = [...this.agents.values()]
			.filter(
				(agent) =>
					agent.harness === harness &&
					agent.meta.acp !== "1" &&
					agent.status !== "gone" &&
					agent.pid !== null,
			)
			.map((agent) => agent.pid!);
		const found = await scan.sessions(pids);
		await this.applyScan(
			Array.isArray(found) ? found : found.sessions,
			new Set([harness]),
			startedAt,
			scan.tracksPid === true,
			!Array.isArray(found),
		);
	}

	/**
	 * A session its process left for another (Claude Code's /resume, /clear,
	 * a session switch): one live process is one agent. Everything that
	 * spoke as or waited on the old session moves to the one the process runs
	 * now: its connections (an MCP server started before the switch keeps
	 * the old id), receipts and blocked waits. The old agent leaves the
	 * list. (Needs-you belongs to an approval keyed by agent id: the scan
	 * leaves an agent with a pending prompt alone until it is answered.) Its name, tags and activity stay behind: they
	 * describe the conversation it was (a /clear starts a new one).
	 */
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
		// A wait for the old session to finish ends now if the process is idle.
		if (current.status === "idle") this.waiters.resolveIdle(current);
	}

	/** Drivers with a scanner, for the service's timers. */
	scanners() {
		return DRIVERS.flatMap((d) => (d.scan ? [{ id: d.id, scan: d.scan }] : []));
	}

	markGone(agent: Agent) {
		this.terminalSeen.delete(agent.id);
		if (!this.closed) {
			this.store.releaseName(agent.id);
			this.claudeTurnStops.forget(agent.id);
		}
		this.clearNeedsYou(agent.id);
		this.cancelIdle(agent.id);
		const was = agent.status;
		agent.status = "gone";
		this.noteStatus(agent, was);
		agent.lastSeen = Date.now();
		this.bumpVersion();
		this.events.emit("agent", { action: "gone", agent: toPublic(agent) });
		// A child transport can close while its provider continues running the task.
		if (!isLocalSubagentId(agent.id)) this.waiters.resolveGone(agent);
		this.onSessionClosed?.(agent);
		this.onGone?.(agent);
	}

	/** Re-reads project, branch and worktree for every live agent, one git lookup per folder. */
	async refreshGit() {
		const gits = await gitFor(this.live().map((a) => a.cwd));
		if (this.closed) return;
		for (const agent of this.live()) {
			const git = agent.cwd ? gits.get(agent.cwd) : undefined;
			if (git) this.applyGit(agent, git);
		}
	}

	/** Sets an agent's git fields and auto-tags; self-tags are kept. */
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
		if (changed || agent.tags.join() !== before.join()) {
			this.bumpVersion();
			this.events.emit("agent", { action: "update", agent: toPublic(agent) });
		}
		if (changed) this.events.emit("git", { agentId: agent.id });
	}

	/**
	 * Adds the auto-tags that do not come from git: `model:<id>` and
	 * `machine:<name>`; drops any `needs:` tag a registration claimed.
	 */
	private finishTags(agent: Agent) {
		// `needs:` is never stored: the needs-you hook projects it (see `view`).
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

	/** Renames this machine: every agent's `machine` field and tag follow. */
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

	/**
	 * Tags each agent with the PR it works on, offline: PR refs in the local repo
	 * that point at its branch, else the last PR of its repo named in its own
	 * session log (Claude's pr-link records, `gh pr create` output, PR URLs).
	 * Only the tag pulsar added is replaced; `pr:` tags an agent set stay.
	 */
	async refreshPrs() {
		// Per folder, not per agent: the repo (slug, web page) and the PR its HEAD is on.
		const byCwd = new Map<
			string,
			Promise<[{ slug: string | null; url: string | null }, number | null]>
		>();
		for (const agent of this.live()) {
			if (!agent.cwd) continue;
			let repo = byCwd.get(agent.cwd);
			if (!repo) {
				const cwd = agent.cwd;
				repo = Promise.all([repoOf(cwd), prFromRefs(cwd)]);
				byCwd.set(cwd, repo);
			}
			const [{ slug, url }, fromRefs] = await repo;
			const pr =
				fromRefs ??
				prFromText(
					(await attachedDriver(agent)?.sessionLog?.(agent)) ?? "",
					slug,
				);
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
				agent.tags = agent.tags.filter((t) => !prev || t !== `pr:${prev}`);
				if (next && !agent.tags.includes(`pr:${next}`))
					agent.tags.push(`pr:${next}`);
				agent.meta.autoPr = next;
				changed = true;
			}
			if (changed) {
				this.bumpVersion();
				this.events.emit("agent", { action: "update", agent: toPublic(agent) });
				this.events.emit("git", { agentId: agent.id });
			}
		}
		// Forget folders no live agent works in any more.
		for (const cwd of this.repoUrls.keys())
			if (!byCwd.has(cwd)) this.repoUrls.delete(cwd);
	}

	/**
	 * Sets the issue pulsar detected for an agent (src/service/issues.ts):
	 * replaces only the `issue:` tag pulsar added, like the PR tag, and
	 * announces a change. `from` says where it was found.
	 */
	setAutoIssue(agent: Agent, n: number | null, from: string | null) {
		const next = n ? String(n) : "";
		const prev = agent.meta.autoIssue ?? "";
		const source = next ? (from ?? "") : "";
		const hasTag = !next || agent.tags.includes(`issue:${next}`);
		if (next === prev && hasTag && (agent.meta.issueFrom ?? "") === source)
			return;
		agent.tags = agent.tags.filter((t) => !prev || t !== `issue:${prev}`);
		if (next && !agent.tags.includes(`issue:${next}`))
			agent.tags.push(`issue:${next}`);
		agent.meta.autoIssue = next;
		agent.meta.issueFrom = source;
		if (agent.status !== "gone") {
			this.bumpVersion();
			this.events.emit("agent", { action: "update", agent: toPublic(agent) });
		}
	}

	/**
	 * The repo page a (re)registered agent starts with: its folder's, as the
	 * last `refreshPrs` read it, else what the agent had. Absent until known.
	 */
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

	/** Fallback activity for sessions with no agent-written summary. */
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
			this.bumpVersion();
			this.events.emit("agent", { action: "update", agent: this.view(agent) });
		}
	}

	/** Model for harnesses whose scanner does not report it (drivers with a `model` hook). */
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
			const model = read ? await read(agent) : null;
			if (this.closed) return;
			if (
				model &&
				model !== agent.model &&
				(agent.sessionId || !agent.model) &&
				this.get(agent.id) === agent &&
				agent.status !== "gone"
			) {
				agent.model = model;
				this.finishTags(agent);
				this.bumpVersion();
				this.events.emit("agent", {
					action: "update",
					agent: this.view(agent),
				});
			}
		}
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
			if (
				agent.status !== "gone" &&
				agent.pid &&
				!pidAlive(agent.pid) &&
				this.sessions.forAgent(agent.id).length === 0
			) {
				this.markGone(agent);
			}
			if (agent.status === "gone" && now - agent.lastSeen > LIMITS.goneGraceMs)
				this.delete(agent.id);
		}
	}

	/** Live agents. A session whose process died is dropped here, before the sweep catches it. */
	live(includeSubagents = false): Agent[] {
		const alive = [...this.agents.values()].filter((a) => {
			if (
				isLocalSubagentId(a.id) &&
				(!includeSubagents || !this.discoveredSubagent(a.id))
			)
				return false;
			if (a.status === "gone") return false;
			if (
				a.pid &&
				!pidAlive(a.pid) &&
				this.sessions.forAgent(a.id).length === 0
			) {
				this.markGone(a);
				return false;
			}
			return true;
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

	/** Children act with the access of the session that controls them. */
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
					(!isLocalSubagentId(a.id) || this.discoveredSubagent(a.id))),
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

	/**
	 * Resolves a single `agent:<target>` address across local and remote agents
	 * without wildcard or selector fallback. Exact id wins, then exact name or
	 * recent former name.
	 */
	resolveAgentAddress(target: string, sender: Agent): Agent[] {
		const pool = [
			...this.live(true),
			...(this.pool ? this.remoteAgents(true) : []),
		].filter(
			(a) =>
				a.id !== sender.id &&
				this.canDiscover(sender, a) &&
				a.status !== "gone",
		);
		const byId = pool.find((a) => a.id === target);
		if (byId) return [byId];
		return this.byName(
			target,
			pool.filter((a) => a.name === target),
			sender,
		);
	}

	/** Live agents a `to` selects, never the sender; an exact name wins over a prefix. */
	resolveTargets(to: string, sender: Agent): Agent[] {
		const selector = parseSelector(to);
		const targets = this.live(selector.kind !== "all").filter(
			(a) =>
				a.id !== sender.id &&
				this.canDiscover(sender, a) &&
				matches(this.view(a), selector),
		);
		return selector.kind === "name"
			? this.byName(selector.value, targets, sender)
			: targets;
	}

	/**
	 * Live agents anywhere in the pool a `to` selects, never the sender; an
	 * exact name wins over a prefix. Remote agents (see `PoolView`) go to the
	 * outbox, never to `Router.deliver`.
	 */
	resolvePool(to: string, sender: Agent): Agent[] {
		if (!this.pool) return this.resolveTargets(to, sender);
		const selector = parseSelector(to);
		const includeSubagents = selector.kind !== "all";
		const targets = [
			...this.live(includeSubagents),
			...this.remoteAgents(includeSubagents),
		].filter(
			(a) =>
				a.id !== sender.id &&
				this.canDiscover(sender, a) &&
				a.status !== "gone" &&
				matches(this.view(a), selector),
		);
		return selector.kind === "name"
			? this.byName(selector.value, targets, sender)
			: targets;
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

	/**
	 * Narrows a bare-name `to`: an exact live name or id wins, then a name
	 * the agent had until a recent rename, then every prefix match.
	 */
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

	/** The human at the terminal, as a sender. */
	operator(): Agent {
		return (
			this.agents.get(OPERATOR_ID) ?? {
				id: OPERATOR_ID,
				name: "operator",
				harness: "cli",
				sessionId: null,
				pid: null,
				cwd: null,
				project: null,
				branch: null,
				machine: this.machine,
				tags: ["harness:cli"],
				status: "idle",
				model: null,
				activity: "the human at the terminal",
				inbound: "accept",
				registered: false,
				reach: "pull",
				lastSeen: Date.now(),
				createdAt: Date.now(),
				meta: {},
			}
		);
	}

	/**
	 * A stored message's sender for a push: who sent it, or, when it has left
	 * the registry, a stand-in with the stored id and name (harness unknown).
	 * Never the operator: that frames the message as the terminal's.
	 */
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

	/** The recipient's copy omits the directory identity of a personal sender. Routing keeps the original. */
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

	/**
	 * The human operator as a sender: `user:<login>`, named "user" (a reserved
	 * name), on the node the request came from. `verified`: the request
	 * carried a passkey session; only then is a send framed as the human
	 * operator's (`[human operator - <name>]`). `name`: from Tailscale.
	 */
	user(login: string, node: string, verified = false, name?: string): Agent {
		const now = Date.now();
		const id = `${USER_PREFIX}${login}`;
		const agent: Agent = {
			id,
			name: "user",
			harness: "user",
			sessionId: null,
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			machine: node,
			tags: ["harness:user"],
			status: "idle",
			model: null,
			activity: `your human operator via Pulsar (${node})`,
			inbound: "accept",
			registered: false,
			reach: "pull",
			lastSeen: now,
			createdAt: this.users.get(id)?.createdAt ?? now,
			meta: {
				operatorName: operatorName(name, login),
				...(verified ? { verified: "1" } : {}),
			},
		};
		this.users.set(id, agent);
		return agent;
	}

	/**
	 * A human sender by id: the operator, or the pool owner (known from an
	 * earlier send, else rebuilt with an unknown node). Null for agent ids.
	 */
	human(id: string): Agent | null {
		if (id === OPERATOR_ID) return this.operator();
		if (!id.startsWith(USER_PREFIX)) return null;
		return (
			this.users.get(id) ?? this.user(id.slice(USER_PREFIX.length), "unknown")
		);
	}

	/**
	 * True only for a pool-owner sender this registry made (from an HTTP user
	 * principal); nothing a socket client registers can pass.
	 */
	isUserSender(agent: Agent): boolean {
		return this.userFraming(agent) === "verified";
	}

	/**
	 * How a send from `agent` is framed: as the user's (a passkey session
	 * backed it), as the app's but unverified, or as an agent's (null).
	 */
	userFraming(agent: Agent): "verified" | "unverified" | null {
		// Only sender objects this registry made for the user (local or a
		// peer's `remoteUser`); nothing an agent registers can be one.
		if (this.users.get(agent.id) !== agent) return null;
		return agent.meta.verified === "1" ? "verified" : "unverified";
	}

	/**
	 * Messages sent by the user with a passkey session. The user's sender
	 * object is replaced on every send, so a message that waits (held, or
	 * queued for a session without pulsar) must carry its own flag: it is
	 * recorded here when the message is first delivered and read when it is
	 * pushed. In memory only: after a restart a waiting user message is
	 * framed as unverified, never the other way round.
	 */
	private verifiedMessages = new Set<string>();

	noteMessageFraming(messageId: string, sender: Agent) {
		if (this.userFraming(sender) !== "verified") return;
		this.verifiedMessages.add(messageId);
		if (this.verifiedMessages.size > 20_000) {
			const oldest = this.verifiedMessages.values().next().value;
			if (oldest !== undefined) this.verifiedMessages.delete(oldest);
		}
	}

	/** An edit by an unproven caller: the message is pushed as unverified from now on. */
	unverifyMessage(messageId: string) {
		this.verifiedMessages.delete(messageId);
	}

	/** The name a verified operator send is tagged with (Tailscale display name, else login). */
	operatorNameOf(sender: Agent): string {
		const login = sender.id.startsWith(USER_PREFIX)
			? sender.id.slice(USER_PREFIX.length)
			: sender.id;
		return operatorName(sender.meta.operatorName, login);
	}

	/** How a message is framed: by its own flag, never by the sender's current state. */
	messageFraming(
		messageId: string,
		sender: Agent,
	): "verified" | "unverified" | null {
		const now = this.userFraming(sender);
		if (now === null) return now;
		return this.verifiedMessages.has(messageId) ? "verified" : "unverified";
	}

	/**
	 * Whoever sent a stored message: an agent, a human, a sender on another
	 * machine (a copy a peer delivered: `<machineId>/<id>`), or undefined.
	 */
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
			// The sender as it arrived (its node).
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

	/**
	 * The pool owner as a sender on another node (`<machineId>/user:<login>`).
	 * Only federation makes one, after the home node checked the login; like
	 * `user`, it frames pushes as the user's.
	 */
	remoteUser(machineId: string, login: string, node: string): Agent {
		const id = `${machineId}/${USER_PREFIX}${login}`;
		const now = Date.now();
		const agent: Agent = {
			id,
			name: "user",
			harness: "user",
			sessionId: null,
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			machine: node,
			tags: ["harness:user"],
			status: "idle",
			model: null,
			activity: `your human operator via Pulsar (${node})`,
			inbound: "accept",
			registered: false,
			reach: "pull",
			lastSeen: now,
			createdAt: this.users.get(id)?.createdAt ?? now,
			meta: {
				machineId,
				localId: `${USER_PREFIX}${login}`,
			},
		};
		this.users.set(id, agent);
		return agent;
	}

	/** The agent a caller speaks as; `not_registered` when it has none. */
	self(caller: Caller): Agent {
		const id = agentIdOf(caller.principal);
		const agent = id ? this.agents.get(id) : undefined;
		if (!agent)
			throw new RpcError(
				"not_registered",
				"this connection has not said hello",
			);
		return agent;
	}

	/** Who sends: the caller's agent, or the operator for a plain CLI connection. */
	sender(caller: Caller): Agent {
		if (agentIdOf(caller.principal)) return this.self(caller);
		return this.operator();
	}

	/** One MCP connection owns a session id; a second claimant is refused. */
	checkClaim(caller: Caller, reg: Registration) {
		if ((reg.role !== "mcp" && reg.role !== "wake") || !reg.sessionId) return;
		const id = this.agentId(reg.harness, reg.sessionId, reg.pid);
		if (
			this.sessions
				.forAgent(id)
				.some((c) => c !== caller && this.sessions.role(c) === reg.role)
		) {
			throw new RpcError(
				reg.role === "wake" ? "native_wake_bound" : "session_claimed",
				`${id} is already served by another connection`,
			);
		}
	}

	/** A connection closed: the agent it served may be gone now. */
	detach(caller: Caller, role: Registration["role"] | null) {
		// A CLI call made from inside an agent borrows its identity; it never owns presence.
		const id = agentIdOf(caller.principal);
		if (!id || role === "cli") return;
		const agent = this.agents.get(id);
		if (!agent) return;
		if (this.sessions.forAgent(agent.id).length === 0) {
			// A scanner may still see the session by its pid; otherwise it is gone.
			if (
				!agent.pid ||
				!pidAlive(agent.pid) ||
				!attachedDriver(agent)?.scan?.tracksPid
			)
				this.markGone(agent);
			agent.registered = false;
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

	/** Marks a local live/gone agent as handed off to `toId`. */
	markHandedOff(source: Agent, toId: string) {
		if (isRemote(source)) return;
		source.meta.handedOffTo = toId;
		source.meta.handedOffAt = String(Date.now());
		if (!source.tags.includes("handed-off")) source.tags.push("handed-off");
		this.bumpVersion();
		this.events.emit("agent", { action: "update", agent: this.view(source) });
	}

	setIdentity(me: Agent, p: SetIdentityInput) {
		if (typeof p.name === "string" && p.name.trim()) me.meta.nameFrom = "self";
		if (typeof p.name === "string" && p.name.trim())
			me.name = this.uniqueName(slug(p.name.trim()) || me.name, me.id);
		// `machine:` and `needs:` are pulsar's: an agent can neither claim another
		// machine nor say it needs the user, and cannot drop either.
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
		// An agent that moved to another folder or worktree says so; git tags
		// follow. (The service drops a `cwd` that does not exist first.)
		if (typeof p.cwd === "string" && p.cwd.startsWith("/")) {
			const cwd = p.cwd;
			me.cwd = cwd;
			// Never a git call on the request path: the cached answer now (the
			// service warms it first), the fresh one when it arrives.
			const cached = cachedGitInfo(cwd);
			if (cached) this.applyGit(me, cached);
			void gitInfoAsync(cwd, { lane: "user" }).then((git) => {
				// The record now (a scan may have replaced `me`).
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
			p.inbound === "hold" ||
			p.inbound === "refuse"
		) {
			const before = me.inbound;
			me.inbound = p.inbound as InboundPolicy;
			if (before !== "accept" && me.inbound === "accept") this.onRelease(me);
		}
		this.store.saveIdentity(
			me.id,
			{
				// Only a chosen name is kept: a harness or default name is re-derived.
				name: me.meta.nameFrom === "self" ? me.name : null,
				// The PR and issue tags pulsar detected are re-detected, not saved as the agent's own.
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
		this.bumpVersion();
		this.events.emit("agent", { action: "update", agent: toPublic(me) });
		return { agent: toPublic(me) };
	}

	setStatus(agent: Agent, status: AgentStatus) {
		if (isLocalSubagentId(agent.id)) this.childReportsStatus.add(agent);
		const was = agent.status;
		agent.lastSeen = Date.now();
		if (status === "idle" || status === "unknown") {
			if (this.holdIdle(agent, status, agent.lastSeen)) return;
		} else this.cancelIdle(agent.id);
		agent.status = status;
		this.noteStatus(agent, was);
		this.bumpVersion();
		if (status === "idle" && was !== "idle") this.waiters.resolveIdle(agent);
	}

	/**
	 * Applies a driver's status reading (`liveStatus`): a change is dated
	 * from when it happened (`since`, e.g. a rollout's turn event), not when
	 * it was read, and announced. A gone or deleted agent is left alone.
	 */
	applyLiveStatus(agent: Agent, status: "busy" | "idle", since: number) {
		if (this.agents.get(agent.id) !== agent || agent.status === "gone") return;
		const at = Math.min(since, Date.now());
		if (status === "busy") this.cancelIdle(agent.id);
		else if (this.holdIdle(agent, status, at)) return;
		const was = agent.status;
		if (was === status) {
			// A turn that ended and a new one that began between two readings.
			if (at > this.statusSince(agent)) {
				this.statusAt.set(agent.id, at);
				this.bumpVersion();
				this.events.emit("agent", { action: "update", agent: toPublic(agent) });
			}
			return;
		}
		agent.status = status;
		// `unknown` shows as idle, but now we know when it went idle.
		if (was === "unknown") {
			this.statusAt.set(agent.id, at);
			if (status === "busy") this.emitStatus(agent, was, at);
		} else this.noteStatus(agent, was, at);
		this.bumpVersion();
		if (status === "idle") this.waiters.resolveIdle(agent);
		this.events.emit("agent", { action: "update", agent: toPublic(agent) });
	}
}

/** The status as shown: `unknown` reads as idle. */
const shown = (s: AgentStatus | undefined) => (s === "unknown" ? "idle" : s);

function idleSettleDefault(): number {
	const env = Number(process.env.PULSAR_IDLE_SETTLE_MS);
	return Number.isFinite(env) && env >= 0 && process.env.PULSAR_IDLE_SETTLE_MS
		? env
		: 4000;
}

/** Status tracing for debugging busy/idle (PULSAR_DEBUG_STATUS=1). */
function traceStatus(line: string) {
	if (process.env.PULSAR_DEBUG_STATUS === "1") daemonLog(`status: ${line}`);
}
