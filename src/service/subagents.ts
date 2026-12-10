import { realpath } from "node:fs/promises";
import { cachedGitInfo, gitInfoAsync } from "../git.ts";
import {
	listAcpAndNativeChildren,
	managedAcpSubagentDriver,
} from "../harnesses/acp-child-index.ts";
import { acpTranscriptPath } from "../harnesses/acp-transcript.ts";
import { nativeChildEdits } from "../harnesses/antigravity-child-edits.ts";
import { gooseManagedChildren } from "../harnesses/goose-children.ts";
import { attachedDriver, driverFor, pushFor } from "../harnesses/index.ts";
import { kimiManagedChildren } from "../harnesses/kimi-children.ts";
import { ompChildKey, ompRootId } from "../harnesses/omp-child-id.ts";
import {
	parentMessageInstruction,
	parentMessageRecipient,
	parentMessageSupportsAttachments,
} from "../harnesses/parent-message.ts";
import { piResumeSession } from "../harnesses/pi-child-resume.ts";
import { qwenManagedChildren } from "../harnesses/qwen-children.ts";
import type { FoundSubagent, HarnessDriver } from "../harnesses/types.ts";
import { vibeAgentPath } from "../harnesses/vibe-child-address.ts";
import type {
	SubagentCounts,
	SubagentList,
	SubagentMessaging,
	SubagentRow,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { ResolvedTranscript } from "../transcripts/tailer.ts";
import type { TranscriptEvent } from "../transcripts/types.ts";
import type { Agent } from "../types.ts";
import type { Principal } from "./caller.ts";
import {
	type ChildStatus,
	changedChildren,
	observedAgent,
} from "./child-status.ts";
import type { EventBus } from "./events.ts";
import {
	isAddress,
	isLocalSubagentId,
	type PoolView,
	SUB_MARK,
	splitAddress,
	splitSubagentId,
} from "./pool.ts";
import type { Registry } from "./registry.ts";
import { archiveAddress } from "./session-history.ts";

/**
 * Subagents: children an agent's harness runs for it
 * (Claude Task calls and teammates, Codex spawned threads, omp tasks,
 * OpenCode child sessions). They are not agents: they live here, never in
 * the registry, so selectors, `*`, broadcasts, counts and `list_agents`
 * never see them. Only their own id (`<parent>/sub:<key>`) reaches one.
 *
 * File-backed drivers report a cheap change stamp. API-backed drivers are
 * queried on the first sweep, then less often for quiet parents. Opening a
 * child list or receiving a spawn event refreshes it on demand.
 */

/** A listed parent is listed again on demand at most this often. */
const FRESH_MS = 2000;
/** Harnesses with no cheap stamp (API-backed) are swept at most this often per parent. */
const API_SWEEP_MS = 30_000;
/** A parent someone looked at stays watched (swept even without a stamp) this long. */
const WATCH_MS = 5 * 60_000;
/** Most subagents kept per parent (live ones first, then newest). */
const MAX_PER_PARENT = 200;
/** A parent with a running or idle subagent is listed again at least this often (idle ends without a file change). */
const LIVE_SWEEP_MS = 15_000;
/** A parent with any subagents is listed again at least this often, so old finished ones age out. */
const STALE_SWEEP_MS = 10 * 60_000;
/**
 * A subagent that finished longer ago than this is left out of lists and
 * counts (even with "Show finished subagents"). Its id still resolves, so
 * a parent's transcript card can open it.
 */
export const DONE_KEEP_MS = 24 * 60 * 60_000;
type ChildDriver = Pick<HarnessDriver, "label" | "subagents" | "transcript">;

// Current Antigravity versions report native child tools on the ACP root.
// Prefer protocol announcements when a provider supplies both representations.
const antigravityManagedChildren: ChildDriver = {
	label: "Antigravity",
	subagents: {
		async stamp(agent) {
			const values = await Promise.all([
				driverFor("antigravity")?.subagents?.stamp?.(agent),
				managedAcpSubagentDriver.subagents?.stamp?.(agent),
			]);
			return values.join(":");
		},
		list: (agent) =>
			listAcpAndNativeChildren(agent, (parent) =>
				driverFor("antigravity")!.subagents!.list(parent),
			),
		async transcript(parent, child) {
			const source =
				child.key === child.sessionId
					? driverFor("antigravity")
					: managedAcpSubagentDriver;
			const transcript = await source?.subagents?.transcript?.(parent, child);
			if (!transcript) return null;
			if (
				child.key === child.sessionId &&
				parent.sessionId &&
				transcript.source.kind === "poll"
			) {
				return {
					...transcript,
					source: nativeChildEdits(
						transcript.source,
						acpTranscriptPath("antigravity", parent.sessionId),
						parent.sessionId,
						child.key,
					),
				};
			}
			return transcript;
		},
	},
};

function childDriver(agent: Agent): ChildDriver | null {
	if (agent.harness === "goose" && agent.meta.acp === "1")
		return gooseManagedChildren;
	if (agent.harness === "qwen" && agent.meta.acp === "1")
		return qwenManagedChildren;
	if (agent.harness === "kimi" && agent.meta.acp === "1")
		return kimiManagedChildren;
	if (
		agent.harness === "antigravity" &&
		agent.meta.acp === "1" &&
		agent.meta.acpToolScope === "1"
	)
		return antigravityManagedChildren;
	return agent.meta.acp === "1"
		? managedAcpSubagentDriver
		: attachedDriver(agent);
}

interface Entry {
	stamp: string | null;
	found: FoundSubagent[];
	/** Every found subagent's row (lookups by id). */
	rows: SubagentRow[];
	/** Native direct targets verified by the latest discovery pass. */
	direct: Map<string, Agent>;
	aliases: Set<string>;
	/** The rows lists and counts show: without long-finished ones. */
	listed: SubagentRow[];
	/** Found ones still running or idle. */
	live: number;
	counts: SubagentCounts | undefined;
	listedAt: number;
	statuses: Map<string, ChildStatus>;
	inflight: Promise<void> | null;
	/** One more listing, asked for while `inflight` ran (it may miss a new file). */
	again: Promise<void> | null;
	watchedAt: number;
	key: string;
}

/** Where a message to a subagent of this harness goes. */
function messagingFor(
	driver: ChildDriver | null | undefined,
	parentName: string,
	child: FoundSubagent,
	mode: "native" | "pull" | "inbox" | "parent",
): SubagentMessaging {
	const label = driver?.label ?? "This harness's";
	if (mode === "pull")
		return {
			mode: "direct",
			note: `Queued for ${child.name}. It receives the message at its next supported hook. Pulsar does not wake it.`,
		};
	if (mode === "inbox")
		return {
			mode: "direct",
			note: `Queued for ${child.name}. It receives the message in its own inbox or wait call. Pulsar does not wake it.`,
		};
	if (mode === "native")
		return {
			mode: "direct",
			note: `Goes straight into this subagent's own ${label} session.`,
		};
	return {
		mode: "parent",
		note: `${child.name} cannot receive a direct message now. Send via parent delivers it to ${parentName}, with ${child.name} named in the message.`,
	};
}

/** The text a redirected message carries, so the parent knows who it is for. */
export function forParentBody(
	sub: SubagentRow,
	body: string,
	forwardAttachments = false,
): string {
	const key = sub.id.slice(sub.id.lastIndexOf(SUB_MARK) + SUB_MARK.length);
	const piSession =
		sub.state === "done" &&
		sub.harness === "pi" &&
		piResumeSession(sub.parentId, key, sub.piResumeSessionId);
	if (piSession) {
		const args = {
			resume: key,
			subagent_type: "general-purpose",
			description: "Continue the existing task",
			prompt: body,
		};
		return `Use your native Agent tool to resume the completed pi child. Its full Agent ID is ${key} and its pi session ID is ${piSession}. Pass these tool arguments unchanged.${forwardAttachments ? " Leave file reads to the child." : ""} If the child cannot be resumed, report that to the sender. Do not start another agent.\n\n${JSON.stringify(args)}`;
	}
	if (
		sub.harness === "mistral-vibe" &&
		parentMessageRecipient(sub.parentId, key, sub.parentMessageRecipient)
	) {
		const path = vibeAgentPath(sub.parentMessagePath);
		if (path)
			return `Use your native agents.send_message tool through run_typescript to forward this message to the existing Vibe child. If the path is unavailable, report that to the sender. Use these exact tool arguments.\n\n${JSON.stringify({ agent_path: path, message: body })}`;
	}
	const kimiRecipient =
		sub.harness === "kimi" &&
		parentMessageRecipient(sub.parentId, key, sub.parentMessageRecipient);
	if (kimiRecipient) {
		const args = {
			resume: kimiRecipient,
			description: "Continue the existing task",
			prompt: body,
		};
		return `Use the native Agent tool with these exact arguments. Keep the existing child and its model. If resuming fails, report the failure.\n\n${JSON.stringify(args)}`;
	}
	const instruction = parentMessageInstruction(
		sub.parentId,
		key,
		sub.parentMessageRecipient,
		forwardAttachments,
	);
	if (instruction) return `${instruction}\n\n${body}`;
	return `For your subagent "${sub.name}" (${key}): ${body}`;
}

function childRow(
	agent: Agent,
	f: FoundSubagent,
	messaging: SubagentMessaging,
	hasTranscript: boolean,
	parentSubId: string | null = null,
	name?: string,
	archived = false,
): SubagentRow {
	const row: SubagentRow = {
		id: (f.ompRootId ?? agent.id) + SUB_MARK + f.key,
		...(f.codexTaskAddress && { codexTaskAddress: f.codexTaskAddress }),
		...(archived && { archived: true as const }),
		...(!archived &&
			agent.harness === "mistral-vibe" &&
			agent.meta.acp === "1" &&
			!f.parentKey &&
			vibeAgentPath(f.parentMessagePath) &&
			parentMessageRecipient(agent.id, f.key, f.sessionId) && {
				parentMessagePath: f.parentMessagePath,
				parentMessageRecipient: f.sessionId!,
			}),
		...(!archived &&
			(agent.harness === "antigravity" ||
				(agent.harness === "goose" && !f.parentKey && agent.meta.acp === "1") ||
				(agent.harness === "qwen" &&
					f.qwenBackgroundTask &&
					agent.meta.acp === "1") ||
				((agent.harness === "claude" || agent.harness === "codex") &&
					agent.meta.acp === "1")) && {
				parentMessageRecipient: parentMessageRecipient(
					agent.id,
					f.key,
					f.sessionId,
				),
			}),

		...(!archived &&
			agent.harness === "kimi" &&
			agent.meta.acp === "1" &&
			f.state === "done" &&
			!f.parentKey &&
			f.file &&
			!f.sessionId && {
				parentMessageRecipient: parentMessageRecipient(agent.id, f.key, f.key),
			}),
		...(!archived &&
			agent.harness === "pi" &&
			agent.meta.acp !== "1" &&
			f.state === "done" &&
			!f.parentKey &&
			f.file && {
				piResumeSessionId: piResumeSession(agent.id, f.key, f.sessionId),
			}),
		parentId: agent.id,
		cwd: f.cwd ?? agent.cwd,
		name: name ?? f.name,
		harness: agent.harness,
		kind: f.kind,
		color: f.color ?? null,
		agentType: f.agentType,
		...(f.model ? { model: f.model } : {}),
		description: f.description,
		...(f.conversationTitle ? { conversationTitle: f.conversationTitle } : {}),
		state: f.state,
		startedAt: f.startedAt,
		updatedAt: f.updatedAt,
		finishedAt: f.finishedAt,
		callId: f.callId,
		parentSubId: parentSubId,
		hasTranscript: hasTranscript,
		messaging,
		canStop: false,
	};
	if (row.parentMessageRecipient && row.messaging.mode === "parent")
		row.messaging.note = `Send via parent asks ${agent.name} to ${agent.harness === "kimi" ? "resume" : "forward to"} this exact child. The delivery receipt is for the parent.`;
	if (
		(agent.harness === "kimi" || agent.harness === "mistral-vibe") &&
		row.messaging.mode === "parent" &&
		!row.parentMessageRecipient &&
		!archived
	)
		row.messaging.note = `This ${agent.harness === "kimi" ? "Kimi" : "Vibe"} child has no verified message route.`;
	if (row.piResumeSessionId) {
		row.canForwardAttachments = true;
		row.messaging = {
			mode: "parent",
			note: `Send via parent asks ${agent.name} to resume this exact pi child. The delivery receipt is for the parent.`,
		};
	}
	if (!archived && row.cwd && row.hasTranscript) row.canReadChanges = true;
	return row;
}

/** Add historical spawn links without changing the live list or its controls. */
export async function historicalSubagentRows(
	agent: Agent,
	found: FoundSubagent[],
	rows: SubagentRow[],
) {
	if (
		!rows.length ||
		agent.harness !== "antigravity" ||
		agent.meta.acp !== "1" ||
		!agent.sessionId
	)
		return rows;
	const sessions = new Map(
		found.map((child) => [agent.id + SUB_MARK + child.key, child.sessionId]),
	);
	const expected = new Map<string, string>();
	for (const row of rows) {
		const child = sessions.get(row.id);
		const parent = row.parentSubId
			? sessions.get(row.parentSubId)
			: agent.sessionId;
		if (child && parent) expected.set(child, parent);
	}
	const { antigravitySpawnCalls } = await import("../harnesses/antigravity.ts");
	const calls = await antigravitySpawnCalls(agent.sessionId, expected);
	return rows.map((row) => {
		const callId = calls.get(sessions.get(row.id) ?? "");
		return callId && !row.callId ? { ...row, callId } : row;
	});
}

interface ArchivedChildren {
	parent: Agent;
	found: FoundSubagent[];
}
interface ArchivedLookup {
	readAt: number;
	result: Promise<ArchivedChildren | undefined>;
	value?: ArchivedChildren;
	settled?: true;
}

export class Subagents {
	private readonly registry: Registry;
	private readonly events: EventBus;
	private entries = new Map<string, Entry>();
	private _version = 0;

	/** Monotonic version incremented whenever any agent's subagent counts update. */
	get version(): number {
		return this._version;
	}
	private readonly archives = new Map<string, ArchivedLookup>();
	private readonly resolveArchive: (id: string) => Promise<Agent | undefined>;
	private readonly archivedPi = new Map<
		string,
		{ parent: Agent; sub: FoundSubagent }
	>();
	piHostRows: (parent: Agent, key?: string) => Promise<FoundSubagent[]> =
		async () => [];
	/** Set by the service when the node joins a pool. */
	pool: PoolView | null = null;
	/** A verified Claude hook can collect mail for this exact child. */
	managedInbox: (parent: Agent, key: string) => boolean = () => false;
	hookCanDeliver: (parent: Agent, key: string) => boolean = () => false;
	onObserved: (child: Agent) => void = () => {};
	onTurnEnded: (child: Agent) => void = () => {};
	onNativeHookIdle: (child: Agent) => void = () => {};
	hookIdentity: (child: Agent) => Agent = (child) => child;
	/** Set by tests: the clock. */
	now: () => number = Date.now;

	constructor(deps: {
		registry: Registry;
		events: EventBus;
		resolveArchive?: (id: string) => Promise<Agent | undefined>;
	}) {
		this.registry = deps.registry;
		this.events = deps.events;
		this.resolveArchive = deps.resolveArchive ?? (async () => undefined);
	}

	/** The local agent that can have subagents, or undefined. */
	private registeredParent(parentId: string): Agent | undefined {
		let agent = this.registry.get(parentId);
		if (!agent && ompRootId(parentId)) {
			const current = this.registry
				.live()
				.filter(
					(candidate) =>
						candidate.harness === "omp" &&
						candidate.meta.acp !== "1" &&
						archiveAddress(candidate) === parentId,
				);
			if (current.length === 1) agent = current[0];
		}
		return agent;
	}

	private parent(parentId: string): Agent | undefined {
		const agent = this.registeredParent(parentId);
		return agent && childDriver(agent)?.subagents ? agent : undefined;
	}

	private entry(parentId: string): Entry {
		let e = this.entries.get(parentId);
		if (!e) {
			e = {
				stamp: null,
				found: [],
				rows: [],
				direct: new Map(),
				aliases: new Set(),
				listed: [],
				live: 0,
				counts: undefined,
				listedAt: 0,
				statuses: new Map(),
				inflight: null,
				again: null,
				watchedAt: 0,
				key: "",
			};
			this.entries.set(parentId, e);
		}
		return e;
	}

	/** A local agent's counts, once found (undefined: none or not looked yet). */
	counts(agentId: string): SubagentCounts | undefined {
		return this.entries.get(agentId)?.counts;
	}

	/** A local agent's subagents as last listed (no I/O). */
	cached(agentId: string): SubagentRow[] {
		return this.entries.get(agentId)?.listed ?? [];
	}

	/**
	 * Lists a local agent's subagents now (one at a time per agent). Asked
	 * while a listing runs, it lists once more after it, since that one may
	 * have read the folder before the change the caller knows about; callers
	 * that ask meanwhile share that one follow-up.
	 */
	refresh(parentId: string): Promise<void> {
		const agent = this.parent(parentId);
		if (!agent) return Promise.resolve();
		const e = this.entry(agent.id);
		if (e.inflight) {
			e.again ??= e.inflight.then(() => {
				e.again = null;
				return this.refresh(parentId);
			});
			return e.again;
		}
		const run = (async () => {
			try {
				const driver = childDriver(agent)!;
				let found: FoundSubagent[] = [];
				let fresh = true;
				try {
					found =
						agent.harness === "pi" && agent.meta.acp !== "1"
							? await this.piHostRows(agent)
							: await driver.subagents!.list(agent);
				} catch {
					fresh = false;
					found = e.found;
				}
				if (this.registry.closed) return;
				const live = (f: FoundSubagent) => (f.state === "done" ? 1 : 0);
				found.sort((a, b) => live(a) - live(b) || b.startedAt - a.startedAt);
				found = found.slice(0, MAX_PER_PARENT);
				const workspaces = new Set(
					found.flatMap((child) =>
						child.cwd && child.cwd !== agent.cwd && child.state !== "done"
							? [child.cwd]
							: [],
					),
				);
				await Promise.all([...workspaces].map((cwd) => gitInfoAsync(cwd)));
				if (this.registry.closed) return;
				this.apply(agent, e, found, fresh);
			} finally {
				e.listedAt = this.now();
				e.inflight = null;
			}
		})();
		e.inflight = run;
		return run;
	}

	/** A parent that is gone or whose process died: none of its subagents can be alive. */
	private dead(agent: Agent): boolean {
		return (
			agent.status === "gone" ||
			!this.registry.live().some((a) => a.id === agent.id)
		);
	}

	private apply(agent: Agent, e: Entry, found: FoundSubagent[], fresh = true) {
		const parentGone = this.dead(agent);
		if (parentGone)
			found = found.map((f) =>
				f.state === "done"
					? f
					: { ...f, state: "done", finishedAt: f.finishedAt ?? f.updatedAt },
			);
		const driver = childDriver(agent);
		const hasTranscript = Boolean(
			driver?.subagents?.transcript || driver?.transcript,
		);
		const roots = new Map(
			found.flatMap((row) =>
				row.ompRootId ? [[row.key, row.ompRootId] as const] : [],
			),
		);
		const idOf = (key: string) =>
			`${roots.get(key) ?? agent.id}${SUB_MARK}${key}`;
		const keys = new Set(found.map((f) => f.key));
		const previous = e.direct;
		const previousStatuses = this.observations(agent.id);

		e.found = found;
		e.direct = new Map();
		e.aliases = new Set();
		for (const sub of found) {
			if (sub.historyOnly) continue;
			let target = this.record(idOf(sub.key), agent, sub);
			const native = sub.direct || driver?.subagents?.direct;
			const relay = this.registry.wakeRelay(target);
			const nativeHook =
				driver?.subagents?.invocationHook && this.registry.hasNativeHook(agent);
			if (
				sub.sessionId &&
				(native ||
					relay ||
					nativeHook ||
					this.registry.verifiedChildInbox(idOf(sub.key)))
			)
				e.aliases.add(
					this.registry.agentId(agent.harness, sub.sessionId, null),
				);
			if (sub.state === "done") continue;
			const managedInbox =
				agent.meta.acp === "1" && this.managedInbox(agent, sub.key);
			if (managedInbox) target.meta.acpChildInbox = "1";
			if (!relay && managedInbox) {
				target = this.hookIdentity(target);
				target.meta.subagentPull = "inbox";
				target.reach = "pull";
			} else if (!relay && nativeHook) {
				target.meta.subagentPull = "native-hook";
				target.reach = "pull";
			} else if (this.hookCanDeliver(agent, sub.key)) {
				target = this.hookIdentity(target);
				target.meta.subagentPull = "1";
				target.reach = "pull";
			} else {
				if (!relay && (!native || !pushFor(target))) continue;
				target.meta.subagentNative = "1";
			}
			e.direct.set(target.id, target);
		}
		e.rows = found.map((f) =>
			childRow(
				agent,
				f,
				messagingFor(
					driver,
					agent.name,
					f,
					f.state === "done"
						? "parent"
						: e.direct.get(idOf(f.key))?.meta.subagentPull === "inbox"
							? "inbox"
							: e.direct.get(idOf(f.key))?.meta.subagentPull
								? "pull"
								: e.direct.has(idOf(f.key)) ||
										this.registry.connectedSubagent(idOf(f.key))
									? "native"
									: this.registry.verifiedChildInbox(idOf(f.key))
										? "inbox"
										: "parent",
				),
				hasTranscript && Boolean(f.file || f.sessionId) && hasSource(driver, f),
				f.parentKey && keys.has(f.parentKey) ? idOf(f.parentKey) : null,
				e.direct.get(idOf(f.key))?.name,
			),
		);
		// Resolve native child targets only after publishing their current rows.
		// Stop and the UI must use the same verified child connection or session.
		for (const [index, row] of e.rows.entries()) {
			if (
				row.parentMessageRecipient &&
				parentMessageSupportsAttachments(agent.id, row.state === "done")
			)
				row.canForwardAttachments = true;
			const connected = this.registry.connectedSubagent(row.id);
			if (
				row.state !== "done" &&
				connected &&
				this.registry.childReportsStatus.has(connected)
			) {
				if (connected.status === "busy") row.state = "running";
				else if (connected.status === "idle" || connected.status === "unknown")
					row.state = connected.status;
			}
			const child = found[index]!;
			if (
				(child.acpCommands === true ||
					this.registry.hasNativeChildCommands(connected) ||
					!!e.direct.get(row.id)?.meta.openCodeChildParent) &&
				row.messaging.mode === "direct" &&
				row.state !== "done"
			) {
				row.canCommands = true;
				if (child.controlsRevision)
					row.controlsRevision = child.controlsRevision;
			}
			const alias =
				child.sessionId &&
				this.registry.agentId(agent.harness, child.sessionId, null);
			if (
				row.state !== "done" &&
				((fresh && child.requiresAction === true) ||
					this.registry.needsYou(row.id) ||
					(alias &&
						e.aliases.has(alias) &&
						child.sessionId !== agent.sessionId &&
						this.registry.needsYou(alias)))
			)
				row.needsYou = true;
			if (row.state !== "running") continue;
			const direct = connected ?? this.localTarget(row.id);
			const target =
				agent.meta.acp === "1"
					? this.record(row.id, agent, found[index]!)
					: direct;
			row.canStop = !!target && this.registry.canStop(target);
			row.canSteer = !!direct && this.registry.canSteer(direct);
		}
		const cutoff = this.now() - DONE_KEEP_MS;
		e.listed = e.rows.filter(
			(r) => r.state !== "done" || (r.finishedAt ?? r.updatedAt) >= cutoff,
		);
		const listed = new Set(e.listed.map((r) => r.id));
		const waiting = new Set(
			e.listed.filter((row) => row.needsYou).map((row) => row.id),
		);
		e.statuses.clear();
		for (const sub of found) {
			const id = idOf(sub.key);
			const status = parentGone
				? "gone"
				: !fresh
					? "unknown"
					: (sub.waitStatus ??
						(sub.state === "running"
							? "busy"
							: sub.state === "done"
								? "gone"
								: sub.state));
			if (listed.has(id) || status === "busy" || status === "idle")
				e.statuses.set(sub.key, {
					key: sub.key,
					...(sub.ompRootId && { ompRootId: sub.ompRootId }),
					name: e.direct.get(id)?.name ?? sub.name,
					status,
					...(waiting.has(id) ? { needsYou: true } : {}),
				});
		}

		e.live = found.filter((f) => f.state !== "done").length;
		const running = e.listed.filter((r) => r.state === "running").length;
		const done = e.listed.filter((r) => r.state === "done").length;
		const counts = e.listed.length
			? {
					total: e.listed.length,
					running,
					done,
					...(waiting.size ? { waiting: waiting.size } : {}),
				}
			: undefined;
		const key = JSON.stringify(e.listed, (k, v) =>
			k === "updatedAt" && typeof v === "number" ? Math.floor(v / 60_000) : v,
		);
		const changed = key !== e.key;
		e.key = key;
		e.counts = counts;
		if (changed) this._version++;
		const before = new Map(
			previousStatuses.map((sub) => [sub.key, sub.status]),
		);
		changedChildren(previousStatuses, this.observations(agent.id), (sub) => {
			const child = observedAgent(agent, sub);
			this.onObserved(child);
			if (
				fresh &&
				!parentGone &&
				before.get(sub.key) === "busy" &&
				(sub.status === "idle" ||
					found.some((row) => row.key === sub.key && row.state === "done"))
			)
				this.onTurnEnded(child);
		});
		if (changed) this.events.emit("subagents", { agentId: agent.id, counts });
		if (driver?.subagents?.invocationHook || agent.meta.acp === "1")
			for (const child of e.direct.values())
				if (
					(driver?.subagents?.invocationHook ||
						child.meta.acpChildPrompt === "1") &&
					child.status === "idle" &&
					previous.get(child.id)?.status === "busy"
				)
					this.onNativeHookIdle(child);
	}

	/**
	 * The sweep: one cheap check per live agent; lists again only where the
	 * stamp moved, a child still runs, a child is idle (every LIVE_SWEEP_MS),
	 * finished ones may age out (every STALE_SWEEP_MS), or an API-backed
	 * parent needs its first, active, or quiet refresh. A known parent that is gone has all its children done.
	 * Sequential, so it never floods the disk or a harness server.
	 */
	async sweep(waitedParents: ReadonlySet<string> = new Set()) {
		const now = this.now();
		for (const agent of this.registry.live()) {
			if (this.registry.closed) return;
			const sub = childDriver(agent)?.subagents;
			if (!sub) continue;
			if (waitedParents.has(agent.id)) {
				await this.refresh(agent.id);
				continue;
			}
			const e = this.entries.get(agent.id);
			const running = (e?.counts?.running ?? 0) > 0;
			const since = now - (e?.listedAt ?? 0);
			// Idle ends (a teammate leaves its team, a thread goes quiet) with
			// no file change; finished ones age out of the list.
			const due =
				!!e &&
				((e.live > 0 && since >= LIVE_SWEEP_MS) ||
					(e.found.length > 0 && since >= STALE_SWEEP_MS));
			if (sub.stamp) {
				let stamp: string | null = null;
				try {
					stamp = await sub.stamp(agent);
				} catch {}
				if (stamp === null && !e) continue;
				const entry = e ?? this.entry(agent.id);
				if (stamp !== entry.stamp || running || due) {
					entry.stamp = stamp;
					await this.refresh(agent.id);
				}
				continue;
			}
			// API-backed parents have no folder stamp. Populate their sidebar
			// counts even if nobody opens their transcript or child list.
			const watched = !!e?.watchedAt && now - e.watchedAt < WATCH_MS;
			const active = agent.status === "busy" || (e?.live ?? 0) > 0 || watched;
			if (!e?.listedAt || since >= (active ? API_SWEEP_MS : STALE_SWEEP_MS))
				await this.refresh(agent.id);
		}
		// Parents that left: drop them (they come back listed if they return).
		// Parents still known but gone: their subagents are all done.
		for (const [id, e] of this.entries) {
			const agent = this.registry.get(id);
			if (!agent) this.entries.delete(id);
			else if (e.live > 0 && this.dead(agent)) this.apply(agent, e, e.found);
		}
	}

	parentGone(parent: Agent) {
		const entry = this.entries.get(parent.id);
		if (entry?.live) this.apply(parent, entry, entry.found);
	}

	async refreshWaitTarget(name: string, sender: Agent) {
		name = this.registry.localWaitId(name);
		// A direct id can be known to the caller before our first scheduled scan.
		let id: string | undefined;
		if (!/[=*,]/.test(name) && isLocalSubagentId(name)) id = name;
		else if (this.entries.size && !isAddress(name)) {
			const matches = this.registry.resolveWaitTargets(name, sender);
			if (matches.length === 1 && isLocalSubagentId(matches[0]!.id))
				id = matches[0]!.id;
		}
		if (id) await this.refresh(splitSubagentId(id)!.parentId);
	}

	/** Someone looks at this parent: keep it current. */
	watch(parentId: string) {
		const e =
			this.entries.get(parentId) ??
			(this.parent(parentId) ? this.entry(parentId) : null);
		if (e) e.watchedAt = this.now();
	}

	/**
	 * Live transcript events of a parent: a subagent call or sidechain
	 * record means its children changed; list again soon.
	 */
	noteEvents(parentId: string, events: TranscriptEvent[]) {
		if (!this.parent(parentId)) return;
		const busy = events.some(
			(ev) =>
				ev.sidechain ||
				ev.subtype === "task" ||
				(ev.kind === "tool_call" &&
					/^(Task|Agent|task|spawn_agent)$/.test(ev.tool?.name ?? "")),
		);
		if (!busy) return;
		const e = this.entry(parentId);
		e.watchedAt = this.now();
		if (this.now() - e.listedAt >= FRESH_MS) void this.refresh(parentId);
	}

	private archive(parentId: string, key?: string) {
		const cacheKey = key ? parentId + SUB_MARK + key : parentId;
		const cached = this.archives.get(cacheKey);
		if (cached && (!cached.settled || this.now() - cached.readAt < FRESH_MS))
			return cached.result;
		const readAt = this.now();
		const result = this.readArchive(parentId, key);
		const entry: ArchivedLookup = { readAt, result };
		this.archives.delete(cacheKey);
		this.archives.set(cacheKey, entry);
		while (this.archives.size > 64)
			this.archives.delete(this.archives.keys().next().value!);
		void result.then(
			(value) => {
				entry.value = value;
				entry.settled = true;
			},
			() => {
				if (this.archives.get(cacheKey) === entry)
					this.archives.delete(cacheKey);
			},
		);
		return result;
	}

	private async readArchive(
		parentId: string,
		key?: string,
	): Promise<ArchivedChildren | undefined> {
		const parent = await this.resolveArchive(parentId);
		if (
			parent?.id !== parentId ||
			parent.status !== "gone" ||
			this.registeredParent(parentId)
		)
			return;
		const driver = childDriver(parent)?.subagents;
		if (!driver) return { parent, found: [] };
		const found =
			parent.harness === "pi" && parent.meta.acp !== "1"
				? await this.piHostRows(parent, key)
				: await (driver.archive?.(parent, key) ?? driver.list(parent));
		if (this.registeredParent(parentId)) return;
		return {
			parent,
			found: found
				.filter((row) => !key || row.key === key)
				.sort((a, b) => b.startedAt - a.startedAt)
				.slice(0, MAX_PER_PARENT)
				.map((row) => ({
					...row,
					state: "done",
					finishedAt: row.finishedAt ?? row.updatedAt,
				})),
		};
	}

	private archivedRow(parent: Agent, sub: FoundSubagent): SubagentRow {
		return childRow(
			parent,
			sub,
			{ mode: "parent", note: "This archived conversation is read-only." },
			Boolean(sub.file || sub.sessionId) && hasSource(childDriver(parent), sub),
			sub.parentKey ? parent.id + SUB_MARK + sub.parentKey : null,
			undefined,
			true,
		);
	}

	private archivedChild(
		id: string,
	): { parent: Agent; sub: FoundSubagent } | undefined {
		const parts = splitSubagentId(id);
		if (
			!parts ||
			!isLocalSubagentId(id) ||
			this.registeredParent(parts.parentId)
		)
			return;
		const archive =
			this.archives.get(id)?.value ?? this.archives.get(parts.parentId)?.value;
		const sub = archive?.found.find((row) => row.key === parts.key);
		return archive && sub ? { parent: archive.parent, sub } : undefined;
	}

	private async readArchivedChild(id: string) {
		const parts = splitSubagentId(id);
		if (
			!parts ||
			!isLocalSubagentId(id) ||
			parts.key.length > 200 ||
			this.registeredParent(parts.parentId)
		)
			return;
		const archive = await this.archive(parts.parentId);
		if (!archive || this.registeredParent(parts.parentId)) return;
		const sub = archive.found.find((item) => item.key === parts.key);
		if (sub) return { parent: archive.parent, sub };
		const exact = await this.archive(parts.parentId, parts.key);
		return !this.registeredParent(parts.parentId) && exact?.found[0]
			? { parent: exact.parent, sub: exact.found[0] }
			: undefined;
	}

	/** Read-only detail lookup. Live control callers continue to use row(). */
	async readRow(id: string): Promise<SubagentRow | undefined> {
		const parts = splitSubagentId(id);
		if (!parts || !isLocalSubagentId(id)) return;
		const hit = await this.readArchivedChild(id);
		if (this.registeredParent(parts.parentId)) return this.row(id);
		return hit ? this.archivedRow(hit.parent, hit.sub) : undefined;
	}

	/** The transcript tailer can see archived children without registering them. */
	transcriptAgent(id: string): Agent | undefined {
		const live = this.agentFor(id);
		if (live) return live;
		const archived = this.archivedChild(id);
		return archived
			? this.record(id, archived.parent, archived.sub)
			: undefined;
	}

	/**
	 * `GET /agents/:id/subagents`: a local agent's (listed now unless fresh),
	 * or a remote one's from its home node.
	 */
	async list(
		agentId: string,
		as?: Principal,
		includeOlder = false,
	): Promise<SubagentList> {
		const local = this.registry.get(agentId) ?? this.parent(agentId);
		if (!local) {
			const remote = splitAddress(agentId);
			if (remote && !remote.localId.includes("/") && this.pool?.subagents)
				return this.pool.subagents(agentId, as, { includeOlder });
			const archived = await this.archive(agentId);
			if (this.registry.get(agentId))
				return this.list(agentId, as, includeOlder);
			if (!archived) throw new RpcError("not_found", `no agent ${agentId}`);
			const items = await historicalSubagentRows(
				archived.parent,
				archived.found,
				archived.found.map((sub) => this.archivedRow(archived.parent, sub)),
			);
			return { agentId, items, total: items.length, running: 0 };
		}
		const e = this.parent(agentId) ? this.entry(local.id) : null;
		if (e) {
			e.watchedAt = this.now();
			if (this.now() - e.listedAt >= FRESH_MS) await this.refresh(agentId);
		}
		const items =
			e && includeOlder
				? await historicalSubagentRows(local, e.found, e.rows)
				: (e?.listed ?? []);
		return {
			agentId,
			items,
			total: items.length,
			running: items.filter((r) => r.state === "running").length,
		};
	}

	/**
	 * `GET /subagents/:id`: one subagent, local (listed when needed) or
	 * remote (look up its exact key on the home node).
	 */
	async get(id: string, as?: Principal): Promise<SubagentRow> {
		const parts = splitSubagentId(id);
		if (parts && !isLocalSubagentId(id)) {
			const list =
				this.pool?.subagents && /^[a-zA-Z0-9_.:-]{1,200}$/.test(parts.key)
					? await this.pool.subagents(parts.parentId, as, { key: parts.key })
					: await this.list(parts.parentId, as);
			const hit = list.items.find((r) => r.id === id);
			if (hit) return hit;
		} else if (parts) {
			const hit = await this.readRow(id);
			if (hit) return hit;
		}
		throw new RpcError("not_found", `no subagent ${id}`);
	}

	/** Only the home can grant attachments for this verified child/parent pair. */
	async attachmentForwardScope(
		parentId: string,
		childId: string,
		expectedSession?: string | null,
	): Promise<string | undefined> {
		if (
			!isLocalSubagentId(childId) ||
			splitSubagentId(childId)?.parentId !== parentId
		)
			return;
		const parent = this.registry.get(parentId);
		if (!parent || parent.status === "gone") return;
		const row = await this.row(childId);
		if (
			!row?.canForwardAttachments ||
			(expectedSession !== undefined &&
				(row.piResumeSessionId ?? null) !== expectedSession)
		)
			return;
		// A pi plugin record key and an SDK session UUID are separate identities.
		// A stored upload must not follow a re-bound plugin key.
		return JSON.stringify(
			row.piResumeSessionId
				? [parentId, childId, row.piResumeSessionId]
				: [parentId, childId],
		);
	}

	/** A local subagent’s row by id, listing its parent when needed. */
	async row(id: string): Promise<SubagentRow | undefined> {
		const parts = splitSubagentId(id);
		if (!parts || !isLocalSubagentId(id)) return undefined;
		const parent = this.parent(parts.parentId);
		if (!parent) return;
		const hit = this.entries.get(parent.id)?.rows.find((row) => row.id === id);
		if (
			parent.harness === "pi" &&
			parent.meta.acp !== "1" &&
			(!hit || hit.state === "done")
		) {
			const [sub] = await this.piHostRows(parent, parts.key);
			this.archivedPi.delete(id);
			if (!sub || sub.key !== parts.key) return;
			if (sub.state === "done") {
				if (this.archivedPi.size >= 64)
					this.archivedPi.delete(this.archivedPi.keys().next().value!);
				this.archivedPi.set(id, { parent, sub });
				return childRow(
					parent,
					sub,
					messagingFor(childDriver(parent)!, parent.name, sub, "parent"),
					!!sub.file,
				);
			}
		} else if (hit) return hit;
		await this.refresh(parent.id);
		return this.entries.get(parent.id)?.rows.find((row) => row.id === id);
	}

	/** A local subagent's discovered record (sync; only what was listed). */
	private found(id: string): { parent: Agent; sub: FoundSubagent } | undefined {
		const parts = splitSubagentId(id);
		if (!parts || !isLocalSubagentId(id)) return undefined;
		const parent = this.parent(parts.parentId);
		const sub =
			parent &&
			this.entries
				.get(parent.id)
				?.found.find(
					(f) =>
						f.key === parts.key &&
						(f.ompRootId ?? parent.id) === parts.parentId,
				);
		const archived = this.archivedPi.get(id);
		return archived &&
			archived.parent === parent &&
			(!sub || sub.state === "done")
			? archived
			: parent && sub
				? { parent, sub }
				: undefined;
	}

	/** Only the primary session's own, currently discovered child file can bind. */
	async ompChild(
		pid: number,
		key: string,
		file: string,
		sessionId: string | undefined,
	) {
		const parentId = this.registry.agentId("omp", null, pid);
		const parent = this.parent(parentId);
		if (
			typeof sessionId !== "string" ||
			!/^[A-Za-z0-9._-]{1,100}$/.test(sessionId) ||
			!parent?.registered ||
			parent.pid !== pid ||
			parent.status === "gone"
		)
			return undefined;
		await this.refresh(parentId);
		const root = ompRootId(archiveAddress(parent));
		if (!root) return undefined;
		const id = `${root}${SUB_MARK}${ompChildKey(sessionId)}`;
		const hit = this.found(id);
		if (
			hit?.parent !== parent ||
			!hit.sub.file ||
			hit.sub.state === "done" ||
			hit.sub.ompTaskKey !== key ||
			hit.sub.sessionId !== sessionId
		)
			return undefined;
		if (hit.sub.file !== file) {
			const [found, claimed] = await Promise.all(
				[hit.sub.file, file].map((path) => realpath(path).catch(() => null)),
			);
			if (!found || found !== claimed) return undefined;
		}
		return this.agentFor(id);
	}

	/**
	 * A local subagent as an `Agent`-shaped record, for the transcript tailer
	 * and for direct delivery. Never added to the registry.
	 */
	agentFor(id: string): Agent | undefined {
		const hit = this.found(id);
		return hit ? this.record(id, hit.parent, hit.sub) : undefined;
	}

	/** An ACP connection can relay interactions only for its announced children. */
	async acpChildForSession(
		parent: Agent,
		sessionId: string,
	): Promise<Agent | undefined> {
		if (parent.meta.acp !== "1" || parent.status === "gone") return;
		let row = this.entries
			.get(parent.id)
			?.found.find((child) => child.sessionId === sessionId);
		if (!row) {
			await this.refresh(parent.id);
			row = this.entries
				.get(parent.id)
				?.found.find((child) => child.sessionId === sessionId);
		}
		return row && !row.historyOnly && row.state !== "done"
			? this.record(`${parent.id}${SUB_MARK}${row.key}`, parent, row)
			: undefined;
	}

	private record(id: string, parent: Agent, sub: FoundSubagent): Agent {
		return {
			id,
			name: sub.name,
			harness: parent.harness,
			sessionId: sub.sessionId,
			pid: null,
			cwd: sub.cwd ?? parent.cwd,
			project: parent.project,
			branch:
				sub.cwd && sub.cwd !== parent.cwd
					? (cachedGitInfo(sub.cwd)?.branch ?? null)
					: parent.branch,
			...(parent.machine ? { machine: parent.machine } : {}),
			tags: [],
			status:
				sub.state === "running"
					? "busy"
					: sub.state === "idle"
						? "idle"
						: sub.state === "unknown"
							? "unknown"
							: "gone",
			model: sub.model ?? null,
			activity: sub.description,
			inbound: "accept",
			registered: false,
			reach: "push",
			lastSeen: sub.updatedAt,
			createdAt: sub.startedAt,
			meta: {
				subagentOf: parent.id,
				subagentKey: sub.key,
				...(sub.ompRootId && { ompChildRoot: sub.ompRootId }),
				...(parent.harness === "opencode" &&
					parent.meta.acp !== "1" &&
					sub.sessionId === sub.key &&
					sub.cwd && {
						openCodeChildParent: sub.parentKey ?? parent.sessionId ?? "",
					}),
				...(parent.meta.acp === "1"
					? {
							acpChild: "1",
							acpChildCancel: sub.acpCancel ? "1" : "0",
							...(sub.acpPrompt && {
								acpChildPrompt: "1",
								...(sub.acpSteer && { acpChildSteer: "1" }),
								...(sub.acpCommands === true && { acpChildCommands: "1" }),
								acpImage: parent.meta.acpImage ?? "0",
							}),
						}
					: {}),
			},
		};
	}

	private statusRow(parentId: string, observation: ChildStatus): ChildStatus {
		const connected = this.registry.connectedSubagent(
			(observation.ompRootId ?? parentId) + SUB_MARK + observation.key,
		);
		const reported =
			connected && this.registry.childReportsStatus.has(connected);
		return connected && reported && observation.status !== "gone"
			? { ...observation, status: connected.status, name: connected.name }
			: observation;
	}

	observations(parentId: string): ChildStatus[] {
		const entry = this.entries.get(parentId);
		return entry
			? [...entry.statuses.values()].map((row) => this.statusRow(parentId, row))
			: [];
	}

	observedAgent(id: string): Agent | undefined {
		const parts = splitSubagentId(id);
		if (!parts) return;
		const parent = this.parent(parts.parentId);
		const row = parent && this.entries.get(parent.id)?.statuses.get(parts.key);
		if (parent && row)
			return observedAgent(parent, this.statusRow(parent.id, row));
	}

	observedAgents(): Agent[] {
		const out: Agent[] = [];
		for (const id of this.entries.keys()) {
			const parent = this.registry.get(id);
			if (parent && parent.status !== "gone")
				for (const child of this.observations(id))
					out.push(observedAgent(parent, child));
		}
		return out;
	}

	/** Native-discovered child addresses, without registering presence or touching disk. */
	addressable(): Agent[] {
		const targets: Agent[] = [];
		const sessions = new Set<string>();
		for (const [parentId, entry] of this.entries) {
			const parent = this.registry.get(parentId);
			if (!parent || parent.status === "gone") continue;
			for (const target of entry.direct.values()) {
				const key = target.sessionId
					? `${target.harness}:${target.sessionId}`
					: target.id;
				if (!this.canAddress(parent, target) || sessions.has(key)) continue;
				sessions.add(key);
				targets.push(target);
			}
		}
		return targets;
	}

	private isServerPromptChild(parent: Agent, sub: FoundSubagent): boolean {
		return (
			(parent.harness === "codex" || parent.harness === "opencode") &&
			parent.status !== "gone" &&
			parent.meta.acp !== "1" &&
			!!sub.sessionId &&
			sub.sessionId !== parent.sessionId &&
			!sub.historyOnly &&
			sub.state !== "done"
		);
	}

	serverPromptChild(id: string): Agent | undefined {
		const hit = this.found(id);
		if (hit && this.isServerPromptChild(hit.parent, hit.sub))
			return this.record(id, hit.parent, hit.sub);
	}

	/** Native server prompts follow ownership even when a child has no input route. */
	serverPromptChildren(harness: string): { child: Agent; parent: Agent }[] {
		if (harness !== "codex" && harness !== "opencode") return [];
		const out: { child: Agent; parent: Agent }[] = [];
		for (const [id, entry] of this.entries) {
			const parent = this.registry.get(id);
			if (parent?.harness !== harness) continue;
			for (const sub of entry.found)
				if (this.isServerPromptChild(parent, sub))
					out.push({
						child: this.record(`${id}${SUB_MARK}${sub.key}`, parent, sub),
						parent,
					});
		}
		return out;
	}

	/** Standalone scan IDs that are already represented by their parent/child relationship. */
	nativeAliases(): Set<string> {
		const ids = new Set<string>();
		for (const [parentId, entry] of this.entries) {
			if (entry.aliases.size && this.registry.get(parentId))
				for (const id of entry.aliases) ids.add(id);
		}
		return ids;
	}

	aliasTarget(id: string): Agent | undefined {
		for (const entry of this.entries.values()) {
			if (!entry.aliases.has(id)) continue;
			for (const target of entry.direct.values())
				if (
					target.sessionId &&
					this.registry.agentId(target.harness, target.sessionId, null) === id
				)
					return this.localTarget(target.id);
		}
	}

	private canAddress(parent: Agent, child: Agent): boolean {
		if (child.meta.subagentPull === "inbox")
			return this.managedInbox(parent, child.meta.subagentKey!);
		if (child.meta.subagentPull === "native-hook") {
			return this.registry.hasNativeHook(parent);
		}
		return child.meta.subagentPull === "1"
			? this.hookCanDeliver(parent, child.meta.subagentKey!)
			: !!this.registry.wakeRelay(child) || !!pushFor(child);
	}

	localTarget(id: string): Agent | undefined {
		const parts = splitSubagentId(id);
		if (!parts || !isLocalSubagentId(id)) return undefined;
		const parent = this.parent(parts.parentId);
		if (!parent || parent.status === "gone") return undefined;
		const entry = this.entries.get(parent.id);
		const row = entry?.rows.find((row) => row.id === id);
		if (row?.state === "done") return undefined;
		const target = entry?.direct.get(id);
		const connected = this.registry.connectedSubagent(id);
		if (connected && row && this.found(id)) return connected;
		if (!target || !this.canAddress(parent, target))
			return this.registry.verifiedChildInbox(id);
		const registered = this.registry.get(id);
		return registered?.registered &&
			registered.status !== "gone" &&
			registered.sessionId === target.sessionId &&
			registered.meta.subagentNative === "1"
			? {
					...registered,
					reach: target.reach,
					status: target.status,
					meta: { ...registered.meta, ...target.meta },
				}
			: target;
	}

	async resolveLocalTarget(id: string): Promise<Agent | undefined> {
		if (!isLocalSubagentId(id)) return undefined;
		const { parentId } = splitSubagentId(id)!;
		const parent = this.parent(parentId);
		const entry = parent && this.entries.get(parent.id);
		if (entry?.inflight) await entry.inflight;
		else if (!entry || this.now() - entry.listedAt >= FRESH_MS)
			await this.refresh(parentId);
		return this.localTarget(id);
	}

	async resolveCommandTarget(id: string): Promise<Agent | undefined> {
		const target = await this.resolveLocalTarget(id);
		if (!target) return;
		// OpenCode's child tree supplies the native session and its immediate
		// parent. A separate MCP or extension connection cannot replace them.
		const native = this.agentFor(id);
		if (
			native?.harness === "opencode" &&
			native.status !== "gone" &&
			native.meta.openCodeChildParent
		)
			return native;
		return target.meta.acpChildCommands === "1" ||
			this.registry.hasNativeChildCommands(target)
			? target
			: undefined;
	}

	/**
	 * Who a direct send to this subagent goes to: the local record (driver
	 * `push` with its own session id), or a remote one the pool hands to its
	 * home node. Undefined when it is not direct or not found.
	 */
	deliveryTarget(row: SubagentRow): Agent | undefined {
		if (row.archived || row.messaging.mode !== "direct" || row.state === "done")
			return undefined;
		if (isLocalSubagentId(row.id)) return this.localTarget(row.id);
		const advertised = this.registry.find(row.id);
		if (advertised && advertised.status !== "gone") return advertised;
		const slash = row.id.indexOf("/");
		const parent = this.registry.find(row.parentId);
		if (!parent || slash <= 0) return undefined;
		return {
			...parent,
			id: row.id,
			name: row.name,
			sessionId: null,
			pid: null,
			tags: [],
			status: row.state === "running" ? "busy" : "idle",
			activity: row.description,
			inbound: "accept",
			reach: "push",
			meta: {
				machineId: row.id.slice(0, slash),
				localId: row.id.slice(slash + 1),
				subagentOf: row.parentId,
			},
		};
	}

	/** The parent of a local subagent record made by `agentFor`. */
	parentOf(agent: Agent): Agent | undefined {
		const id = agent.meta.subagentOf;
		return id ? this.registry.get(id) : undefined;
	}

	/** Where a local subagent's transcript is (the tailer's resolver). */
	async transcript(agent: Agent): Promise<ResolvedTranscript | null> {
		let hit = this.found(agent.id) ?? (await this.readArchivedChild(agent.id));
		if (
			hit?.parent.harness === "pi" &&
			hit.parent.meta.acp !== "1" &&
			hit.sub.state === "done"
		) {
			const [current] = await this.piHostRows(hit.parent, hit.sub.key);
			if (!current || current.key !== hit.sub.key) return null;
			hit = { parent: hit.parent, sub: current };
		}
		if (!hit) return null;
		const { parent, sub } = hit;
		if (sub.fileAvailable === false) return null;
		const driver = childDriver(parent);
		const own = await driver?.subagents?.transcript?.(parent, sub);
		if (own?.source.kind === "file" && own.source.guess) return null;
		if (own)
			return {
				source: own.source,
				parse: own.parse,
				cwd: sub.cwd ?? parent.cwd,
			};
		// A native pi child may use only its verified SDK session file.
		if (
			(parent.harness === "pi" || parent.harness === "omp") &&
			parent.meta.acp !== "1"
		)
			return null;
		// Codex threads, OpenCode sessions: the harness's own transcript of that session.
		if (!sub.sessionId || !driver?.transcript) return null;
		const source = await driver.transcript.locate({
			harness: parent.harness,
			sessionId: sub.sessionId,
			cwd: sub.cwd ?? parent.cwd,
		});
		return source && !(source.kind === "file" && source.guess)
			? { source, parse: driver.transcript.parse, cwd: sub.cwd ?? parent.cwd }
			: null;
	}
}

function hasSource(driver: ChildDriver | null | undefined, f: FoundSubagent) {
	if (f.fileAvailable !== undefined) return f.fileAvailable;
	if (driver?.subagents?.transcript && f.file) return true;
	return Boolean(f.sessionId && driver?.transcript);
}
