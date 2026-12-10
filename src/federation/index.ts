import type { Identity } from "../http/identity.ts";
import type {
	AgentRow,
	AskRequest,
	AskResponse,
	DecideResponse,
	MessageHit,
	NeedsYou,
	ProjectEditOverlap,
	ProjectOverlaps,
	QueueItem,
	QueueState,
	SavedSessionHit,
	SubagentCounts,
	SubagentList,
	Wake,
} from "../http/wire.ts";
import { RpcError } from "../rpc.ts";
import type { RelayedAct } from "../service/acting.ts";
import { authorize } from "../service/authorize.ts";
import type { Principal } from "../service/caller.ts";
import { principalLabel } from "../service/caller.ts";
import type { PulsarService } from "../service/index.ts";
import type { InspectInput, RemoteAnswer } from "../service/inspector.ts";
import type { LaunchRead } from "../service/launch.ts";
import { INTERVALS } from "../service/limits.ts";
import {
	isLocalSubagentId,
	type PoolMachine,
	type PoolView,
	type RemoteApprovals,
	type RemoteQueue,
	type SavedSearchPeer,
	splitAddress,
} from "../service/pool.ts";
import { sharedAddress } from "../shared-address.ts";
import type { Agent, Message, Receipt } from "../types.ts";
import { VERSION } from "../version.ts";
import { dispatchPerform } from "./actions.ts";
import { RemoteAttachmentsRelay } from "./attachments.ts";
import { RemoteChangesReader } from "./changes.ts";
import { RemoteControlsRelay } from "./controls.ts";
import { RemoteDiagnostics } from "./diagnostics.ts";
import { RemoteHosted } from "./hosted.ts";
import { LocalFeed } from "./local.ts";
import { isOwner, type PoolMembers } from "./members.ts";
import {
	applyReceipts,
	flush,
	flushSafe,
	markWaiting,
	outboxTick,
	readyReceipt,
	receiptTick,
	returnAlias,
} from "./outbox.ts";
import {
	clean,
	DEFAULT_FED_PORT,
	type Digest,
	FED_FEATURES,
	FED_HEADER,
	FED_PORT_HEADER,
	FED_PROTOCOL,
	type FedAction,
	type FedAgent,
	type FedHello,
	type FedOrigin,
	type FedSender,
	type FrameResult,
	jitter,
	MAX_BATCH_BYTES,
	MAX_BATCH_FRAMES,
	negotiate,
	PROJECT_OVERLAPS,
	parseHello,
	portOf,
	REPLY_REFS,
	SAVED_MESSAGE_SEARCH,
	SHARED_SESSIONS,
	type UpFrame,
} from "./protocol.ts";
import { receiveFrame } from "./receive.ts";
import { readSse, sseStream } from "./sse.ts";
import { type Peer, PoolState, upgradeReason } from "./state.ts";
import { cleanSubagentList } from "./subagents.ts";
import {
	type Tailnet,
	type TailnetNode,
	type TailnetStatus,
	tailnetRpId,
} from "./tailnet.ts";
import { RemoteTerminalsRelay } from "./terminals.ts";
import { RemoteTranscriptReader } from "./transcripts.ts";
import { RemoteUsage } from "./usage.ts";

export type { Tailnet, TailnetNode, TailnetStatus } from "./tailnet.ts";

export interface FederationIntervals {
	/** How often `tailscale status` is read for new or vanished peers. */
	discoverMs: number;
	/** Heartbeat (digest gossip) period per peer, jittered ±20%. */
	heartbeatMs: number;
	/** Heartbeats missed before a peer counts as unreachable. */
	missed: number;
	/** How often this node's own agents are diffed into a delta. */
	coalesceMs: number;
	/** A registry stream with no delta for this long closes (lazy links). */
	linkIdleMs: number;
	outboxTickMs: number;
	receiptTickMs: number;
	/** A queued message for a peer that stays away this long fails. */
	outboxExpiryMs: number;
	/** Peers are probed again this often (version, name). */
	reprobeMs: number;
	requestTimeoutMs: number;
	/** How long Ask waits for each peer before answering without it. */
	askTimeoutMs: number;
	/** Messages a minute one peer may deliver here. */
	peerSendsPerMinute: number;
}

const FED_INTERVALS: FederationIntervals = {
	discoverMs: 30_000,
	heartbeatMs: 10_000,
	missed: 3,
	coalesceMs: 500,
	linkIdleMs: 120_000,
	outboxTickMs: 1000,
	receiptTickMs: 500,
	outboxExpiryMs: 24 * 3600_000,
	reprobeMs: 10 * 60_000,
	requestTimeoutMs: 10_000,
	askTimeoutMs: 1500,
	peerSendsPerMinute: 600,
};

/** A `/fed` stream this node serves, and who it was opened for. */
interface ServedStream {
	who: Identity;
	machineId: string;
	/** Opened with the user role (approvals, transcripts, changes). */
	asOwner: boolean;
	team: boolean;
	end: () => void;
}

export interface FederationOptions {
	/** Returns an admitted, provider-scoped operator for a team peer. */
	sharedOperator?: (node: TailnetNode) => string | null;
	tailnet: Tailnet;
	/** The pool owner's login; read from the tailnet's self node by default. */
	owner?: string;
	/**
	 * The owner's user id; read from the self node when it is the owner's.
	 * Ownership needs both (logins can repeat on a self-hosted server).
	 */
	ownerId?: string;
	/** The port this node serves on (sent in hello; tried on peers after their bound port). */
	port?: number;
	/** Protocol range to speak (tests simulate a skewed peer). */
	protocol?: [number, number];
	/** The WebAuthn RP id; derived from this node's MagicDNS name by default. */
	rpId?: string;
	/** Who may be in the pool; the service's (the store's) by default. */
	members?: PoolMembers;
	intervals?: Partial<FederationIntervals>;
	/** Deltas kept for replay; an older `since` gets a snapshot. */
	feedLog?: number;
	/** Hello features to announce (tests simulate a peer without `receipts2`). */
	features?: string[];
	log?: (line: string) => void;
}

const MAX_STREAMS_PER_PEER = 4;
const MAX_TRANSCRIPTS_PER_PEER = 16;
/** Forwarded actions one peer may run here a minute. */
const ACTS_PER_MINUTE = 600;

/** A request body as text, or null once it passes `max` bytes (read as it streams, never whole). */
async function readCapped(req: Request, max: number): Promise<string | null> {
	if (Number(req.headers.get("content-length") ?? 0) > max) return null;
	if (!req.body) return "";
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Receipt states that end a delivery attempt (no retry). */
function json(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

function refuse(status: number, code: string, message: string) {
	return json({ error: { code, message } }, status);
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
	return new Response(body, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

function fail(code: string, message: string): FrameResult {
	return { ok: false, code, message };
}

/**
 * The pool: links this daemon to every other pulsar node of the same
 * Tailscale user (and allowed tagged nodes), shares its own agents with
 * them, holds theirs in memory, carries messages and receipts between them,
 * and forwards user actions to an agent's home node.
 *
 * It is the service's `PoolView`, and its `handle` serves `/fed/v1` on the
 * daemon's HTTPS server.
 */
/** How long a relayed acting op (commit, push, PR, launch, upload) may run on the home node. */
const ACTING_RUN_TIMEOUT_MS = 180_000;

export class Federation implements PoolView {
	readonly state = new PoolState();
	readonly feed: LocalFeed;
	private readonly teamFeed: LocalFeed;
	private readonly sharedOperator: (node: TailnetNode) => string | null;
	readonly transcripts: RemoteTranscriptReader;
	readonly changes: RemoteChangesReader;
	readonly usage: RemoteUsage;
	readonly hosted: RemoteHosted;
	readonly diagnostics: RemoteDiagnostics;
	readonly attachments: RemoteAttachmentsRelay;
	readonly controls: RemoteControlsRelay;
	readonly terminals: RemoteTerminalsRelay;
	/** Prompts of remote agents: shared in their records, decided by their home node. */
	readonly approvals: RemoteApprovals = {
		approval: (id) => this.state.approval(id),
		pendingFor: (address) => this.state.pendingApprovals(address),
		options: async (as, id, decision, note, answer) => {
			const rec = this.state.approvalRecord(id);
			if (!rec) throw new RpcError("not_found", "no such approval");
			const r = await this.act(
				`${rec.machineId}/`,
				{
					op: "approval.options",
					id: rec.a.requestId,
					decision,
					...(note ? { note } : {}),
					...(answer ? { answer } : {}),
				},
				as,
			);
			if (r.register === true) return { register: true as const };
			if (!r.options || typeof r.options !== "object")
				throw new RpcError("unreachable", "the home node sent no options");
			return { options: r.options };
		},
		decide: async (as, id, decision, note, assertion, answer) => {
			const rec = this.state.approvalRecord(id);
			if (!rec) throw new RpcError("not_found", "no such approval");
			const r = await this.act(
				`${rec.machineId}/`,
				{
					op: "approval.decide",
					id: rec.a.requestId,
					decision,
					note,
					assertion,
					...(answer ? { answer } : {}),
				},
				as,
			);
			const res = r.response as DecideResponse | undefined;
			if (!res || typeof res.won !== "boolean" || !res.approval)
				throw new RpcError("unreachable", "the home node sent no decision");
			return {
				won: res.won,
				approval: {
					...res.approval,
					requestId: id,
					agentId: `${rec.machineId}/${res.approval.agentId}`,
				},
			};
		},
	};
	private readonly service: PulsarService;
	private readonly tailnet: Tailnet;
	private readonly protocol: [number, number];
	/** Hello features (tests simulate an older peer). */
	private readonly features: string[];
	private readonly port: number;
	readonly members: PoolMembers;
	private readonly iv: FederationIntervals;
	private readonly log: (line: string) => void;
	private owner: string | null;
	private ownerId: string | null;
	private self: TailnetStatus["self"] | null = null;
	private readonly rpIdOverride: string | null;
	private timers: NodeJS.Timeout[] = [];
	private readonly reconnectTimers = new Set<NodeJS.Timeout>();
	private readonly lifetime = new AbortController();
	private get stopped() {
		return this.lifetime.signal.aborted;
	}
	private discovering: Promise<void> | null = null;
	/** Nodes that failed a probe (no pulsar there): retry after a growing wait. */
	private probeBackoff = new Map<string, { until: number; n: number }>();
	private probing = new Map<string, Promise<Peer | null>>();
	private rate = new Map<string, number[]>();
	/** Open `/fed` streams by `stream:<machineId>` / `transcript:<machineId>`. */
	private openStreams = new Map<string, number>();
	/** Streams this node serves, re-checked when the pool changes. */
	private served = new Set<ServedStream>();
	/** Gaps in a row per peer (backoff before the next snapshot). */
	private gaps = new Map<string, number>();
	/** Last inline probe (a not-yet-linked node called) per node id. */
	private inlineProbes = new Map<string, number>();
	/** Last time a machine-id conflict was announced, by node>machine id. */
	private conflicts = new Map<string, number>();

	constructor(service: PulsarService, opts: FederationOptions) {
		this.service = service;
		this.tailnet = opts.tailnet;
		this.protocol = opts.protocol ?? FED_PROTOCOL;
		this.features = opts.features ?? FED_FEATURES;
		this.port = opts.port ?? DEFAULT_FED_PORT;
		this.members = opts.members ?? service.poolMembers;
		this.rpIdOverride = opts.rpId ?? null;
		this.iv = { ...FED_INTERVALS, ...opts.intervals };
		this.log = opts.log ?? (() => {});
		// A tagged node has no user: its owner is set with `pulsar mesh owner`.
		this.owner = opts.owner ?? this.members.owner ?? null;
		this.ownerId = opts.ownerId ?? null;
		service.poolStatus = () => this.tailnet.status();
		service.onPoolForget = (machineId) => {
			this.state.remove(machineId);
			this.recheckServed();
		};
		service.onPoolChange = () => this.recheckServed();
		this.feed = new LocalFeed(service, opts.feedLog);
		this.teamFeed = new LocalFeed(service, opts.feedLog, true);
		this.sharedOperator = opts.sharedOperator ?? (() => null);
		this.transcripts = new RemoteTranscriptReader(this, (notice) =>
			this.service.events.emit("sessionNotice", notice),
		);
		this.changes = new RemoteChangesReader(this);
		this.usage = new RemoteUsage(this);
		this.hosted = new RemoteHosted(this);
		this.diagnostics = new RemoteDiagnostics(this);
		this.attachments = new RemoteAttachmentsRelay(this);
		this.controls = new RemoteControlsRelay(this);
		this.terminals = new RemoteTerminalsRelay(this);
		this.state.selfProtocol = this.protocol;
		this.state.onApproval = (approval) =>
			this.service.events.emit("approval", { approval });
		this.state.onTurn = (address, turn) =>
			this.service.events.emit("agent:turn", { agentId: address, ...turn });
		this.state.onParentGone = (agent) => {
			this.service.waiters.resolveGone(agent);
			this.service.waiters.resolveChildrenGone(agent.id);
		};
		this.state.onChildStatus = (child) => {
			if (child.status === "gone") this.service.waiters.resolveGone(child);
			else this.service.waiters.resolveIdle(child);
		};
		this.state.onIdle = (address) => {
			const agent = this.service.registry.find(address);
			if (
				agent?.status === "idle" &&
				!isLocalSubagentId(agent.meta.localId ?? "")
			)
				this.service.waiters.resolveIdle(agent);
		};
		this.state.onChange = (machineId) =>
			this.service.events.emit("pool", { machineId });
	}

	get machineId(): string {
		return this.service.machineId;
	}

	/** The pool owner's login, once known. */
	get ownerLogin(): string | null {
		return this.owner;
	}

	/** This node's machine name. */
	get nodeName(): string {
		return this.service.machine;
	}

	/** Joins the service and starts discovery, heartbeats and the outbox. */
	async start() {
		for (const p of this.service.store.peers()) this.state.remember(p);
		this.state.selfName = this.service.machine;
		this.service.attachPool(this);
		this.feed.tick();
		const every = (ms: number, fn: () => void) => {
			const t = setInterval(fn, ms);
			t.unref?.();
			this.timers.push(t);
		};
		every(this.iv.coalesceMs, () => this.tick());
		every(this.iv.discoverMs, () =>
			this.discover().catch((e) =>
				this.log(`discovery failed: ${(e as Error).message}`),
			),
		);
		every(this.iv.outboxTickMs, () => this.outboxTick());
		every(this.iv.discoverMs, () => this.forgetStale());
		every(this.iv.receiptTickMs, () =>
			this.receiptTick().catch((e) =>
				this.log(`receipts failed: ${(e as Error).message}`),
			),
		);
		await this.discover();
	}

	/**
	 * Drops per-node bookkeeping that no longer decides anything: inline
	 * probe stamps past their 10 s, conflict stamps past their hour, and
	 * probe backoffs an hour past their window (a node that left the
	 * tailnet; one that comes back starts its backoff again).
	 */
	private forgetStale(now = Date.now()) {
		for (const [id, at] of this.inlineProbes)
			if (now - at > 10_000) this.inlineProbes.delete(id);
		for (const [key, at] of this.conflicts)
			if (now - at > 3600_000) this.conflicts.delete(key);
		for (const [id, b] of this.probeBackoff)
			if (now - b.until > 3600_000) this.probeBackoff.delete(id);
	}

	stop() {
		this.lifetime.abort();
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		for (const t of this.reconnectTimers) clearTimeout(t);
		this.reconnectTimers.clear();
		for (const peer of this.state.peers.values()) peer.stream?.abort();
		for (const s of this.served) s.end();
		this.served.clear();
		this.transcripts.close();
		this.changes.close();
		this.service.attachPool(null);
	}

	// --- PoolView ---

	sharedSessionUrl(address: string): string | null {
		const target = splitAddress(address);
		const peer = target && this.state.peers.get(target.machineId);
		if (
			!target ||
			!peer ||
			peer.link !== "tailnet" ||
			!this.teamPeer(peer.node) ||
			!peer.fed.get(target.localId)?.shared
		)
			return null;
		const revision = peer.fed.get(target.localId)?.sharedRevision;
		if (!revision) return null;
		const id = sharedAddress(target.localId, revision);
		return `${this.rpFor(peer).origins[0]}/#/a/${encodeURIComponent(id)}`;
	}

	observedSubagent(address: string) {
		return this.state.observedSubagent(address);
	}

	observedSubagents(): Agent[] {
		return this.state.observedSubagents();
	}
	hasFreshStatus(machineId: string) {
		const peer = this.state.peers.get(machineId);
		return peer?.link === "tailnet" && peer.bootId !== null;
	}

	agents(): Agent[] {
		return this.state.agents();
	}

	get(address: string): Agent | undefined {
		return this.state.get(address);
	}

	needsYou(address: string): NeedsYou | null {
		return this.state.fedAgent(address)?.needsYou ?? null;
	}

	wake(address: string): Wake | null {
		return this.state.fedAgent(address)?.wake ?? null;
	}

	statusSince(address: string): number | null {
		return this.state.fedAgent(address)?.statusSince ?? null;
	}

	hasTranscript(address: string): boolean {
		return this.state.fedAgent(address)?.hasTranscript ?? false;
	}

	canStop(address: string): boolean {
		return this.state.fedAgent(address)?.canStop === true;
	}

	subagentCounts(address: string): SubagentCounts | null {
		return this.state.fedAgent(address)?.subagents ?? null;
	}

	/** A remote agent's subagents, from its home node, as the original user. */
	async subagents(
		address: string,
		as?: Principal,
		lookup?: { key?: string; includeOlder?: boolean },
	): Promise<SubagentList> {
		const slash = address.indexOf("/");
		const localId = address.slice(slash + 1);
		const r = await this.act(
			address,
			{
				op: "subagents.list",
				agent: localId,
				...(lookup?.key && { key: lookup.key }),
				...(lookup?.includeOlder && { includeOlder: true }),
			},
			as,
		);
		return cleanSubagentList(r.list, address.slice(0, slash), localId);
	}

	/** A local subagent that takes messages directly, as a delivery target. */
	private async subagentTarget(id: string): Promise<Agent | undefined> {
		return this.service.subagents.resolveLocalTarget(id);
	}

	private async hasStopTarget(id: string): Promise<boolean> {
		return isLocalSubagentId(id)
			? Boolean(await this.service.subagents.row(id)) ||
					!!this.service.registry.get(id)
			: !id.includes("/") && !!this.service.registry.get(id);
	}

	/** A local agent, or a local subagent id (the transcript code finds it or says not_found). */
	private knows(id: string): boolean {
		return Boolean(this.service.registry.get(id)) || isLocalSubagentId(id);
	}

	async ask(q: AskRequest, as?: Principal) {
		const peers = [...this.state.peers.values()].filter(
			(p) => p.link === "tailnet",
		);
		const answers: { machineId: string; response: AskResponse }[] = [];
		const missing: string[] = [];
		await Promise.all(
			peers.map(async (peer) => {
				try {
					const r = await this.act(
						`${peer.machineId}/`,
						{
							op: "ask",
							question: q.question,
							...(q.selector ? { selector: q.selector } : {}),
						},
						as,
						this.iv.askTimeoutMs,
					);
					const response = r.response as AskResponse | undefined;
					if (!response || !Array.isArray(response.matches))
						throw new Error("no answer");
					answers.push({ machineId: peer.machineId, response });
				} catch {
					missing.push(peer.name);
				}
			}),
		);
		return { answers, missing };
	}

	/** Search each reachable home directly. Bound concurrent requests and the full search. */
	async searchSavedSessions(
		query: string,
		as: Principal,
	): Promise<SavedSessionHit[]> {
		const peers = [...this.state.peers.values()].filter(
			(p) =>
				p.link === "tailnet" && p.hello?.features.includes("saved-sessions"),
		);
		const remaining = peers.values();
		const deadline = Date.now() + Math.min(2500, this.iv.askTimeoutMs);
		const hits: SavedSessionHit[] = [];
		const worker = async () => {
			for (const peer of remaining) {
				const timeout = deadline - Date.now();
				if (timeout <= 0) break;
				try {
					const r = await this.act(
						`${peer.machineId}/`,
						{ op: "sessions.saved", q: query },
						as,
						timeout,
					);
					if (!Array.isArray(r.items)) continue;
					for (const item of r.items.slice(0, 30) as SavedSessionHit[]) {
						if (
							!item ||
							typeof item.id !== "string" ||
							!item.id ||
							item.id.length > 512 ||
							item.id.includes("/") ||
							(item.project !== null && typeof item.project !== "string") ||
							typeof item.name !== "string" ||
							typeof item.harness !== "string" ||
							!Number.isFinite(item.lastSeen)
						)
							continue;
						hits.push({
							...item,
							id: `${peer.machineId}/${item.id}`,
							machine: peer.name,
						});
					}
				} catch {
					/* A peer can leave or change version during a search. */
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(8, peers.length) }, worker),
		);
		return hits;
	}

	async savedAgent(address: string, as: Principal): Promise<AgentRow> {
		const slash = address.indexOf("/");
		const machineId = address.slice(0, slash);
		const localId = address.slice(slash + 1);
		const peer = this.state.peers.get(machineId);
		if (!peer || !localId || localId.includes("/"))
			throw new RpcError("not_found", "No such conversation");
		if (
			peer.link === "tailnet" &&
			!peer.hello?.features.includes("saved-sessions")
		)
			throw new RpcError(
				"unsupported",
				"This machine does not share saved conversations",
			);
		const r = await this.act(
			address,
			{ op: "sessions.detail", agent: localId },
			as,
		);
		const row = r.row as AgentRow | undefined;
		if (
			row?.id !== localId ||
			row.machineId !== machineId ||
			row.address !== address
		)
			throw new RpcError(
				"not_found",
				"The home machine returned a different conversation",
			);
		return {
			...row,
			id: address,
			openSessions: row.openSessions
				?.filter((s) => typeof s.id === "string" && s.id && !s.id.includes("/"))
				.map((s) => ({ ...s, id: `${machineId}/${s.id}` })),
		};
	}

	/** Ask the home machine to compare its own verified Git worktrees. */
	async projectOverlaps(
		machineId: string,
		project: string,
		as: Principal,
		limit: number,
	): Promise<ProjectOverlaps | null> {
		const peer = this.state.peers.get(machineId);
		if (!peer?.hello?.features.includes(PROJECT_OVERLAPS)) return null;
		try {
			const { result } = await this.act(
				`${machineId}/`,
				{ op: "project.overlaps", project, limit },
				as,
				this.iv.askTimeoutMs,
			);
			const reply = result as Partial<ProjectOverlaps> | undefined;
			if (
				!Array.isArray(reply?.items) ||
				!Array.isArray(reply?.counterparts) ||
				typeof reply.skipped !== "number" ||
				!Number.isSafeInteger(reply.skipped) ||
				reply.skipped < 0
			)
				throw new RpcError(
					"unreachable",
					"The home machine returned invalid overlap evidence",
				);
			const qualify = (items: ProjectEditOverlap[]) =>
				items.flatMap((item) => {
					if (
						!item ||
						typeof item.path !== "string" ||
						!Array.isArray(item.agents)
					)
						return [];
					const agents = new Map<
						string,
						ProjectEditOverlap["agents"][number]
					>();
					for (const agent of item.agents.slice(0, limit)) {
						if (
							!agent ||
							typeof agent.id !== "string" ||
							typeof agent.name !== "string" ||
							!agent.id.includes(":") ||
							splitAddress(agent.id) ||
							clean(agent.id, 1024) !== agent.id
						)
							continue;
						agents.set(agent.id, {
							id: `${machineId}/${agent.id}`,
							name: clean(agent.name, 120),
							...(typeof agent.event === "string" &&
								clean(agent.event, 1024) === agent.event && {
									event: agent.event,
								}),
						});
					}
					return agents.size > 1
						? [
								{
									path: clean(item.path, 4096),
									machine: peer.name,
									agents: [...agents.values()],
								},
							]
						: [];
				});
			return {
				items: qualify(reply.items),
				counterparts: qualify(reply.counterparts),
				skipped: reply.skipped,
			};
		} catch (error) {
			if (
				error instanceof RpcError &&
				["unsupported", "bad_request"].includes(error.code)
			)
				return null;
			throw error;
		}
	}

	/** Archive searches are explicit and stay on each archive's home machine. */
	async searchSavedMessages(
		q: string,
		as: Principal,
		limit: number,
		previous: SavedSearchPeer[],
	) {
		const peers = [...this.state.peers.values()];
		const byId = new Map(previous.map((peer) => [peer.machineId, peer]));
		const results = new Map(byId);
		const deadline = Date.now() + Math.min(3500, this.iv.askTimeoutMs);
		const remaining = peers.values();
		const scan = async () => {
			for (const peer of remaining) {
				const { machineId, name: machine } = peer;
				const prior = byId.get(machineId);
				if (
					prior &&
					!prior.cursor &&
					(prior.status === "complete" || prior.status === "partial")
				)
					continue;
				const timeout = deadline - Date.now();
				const unavailable: SavedSearchPeer = {
					machineId,
					machine,
					status: "unavailable",
					cursor: prior?.cursor,
				};
				if (peer.link !== "tailnet" || timeout <= 0) {
					results.set(machineId, unavailable);
					continue;
				}
				if (!peer.hello?.features.includes(SAVED_MESSAGE_SEARCH)) {
					results.set(machineId, { machineId, machine, status: "unsupported" });
					continue;
				}
				try {
					const r = await this.act(
						`${machineId}/`,
						{
							op: "search.saved",
							q,
							limit,
							...(prior?.cursor && { cursor: prior.cursor }),
						},
						as,
						timeout,
					);
					if (!Array.isArray(r.hits) || !Array.isArray(r.agents))
						throw new Error("No saved search page");
					const cursor =
						typeof r.nextCursor === "string" &&
						/^[a-f0-9-]{36}$/.test(r.nextCursor) &&
						r.nextCursor !== prior?.cursor
							? r.nextCursor
							: undefined;
					const remoteStatus = Array.isArray(r.savedCoverage)
						? r.savedCoverage[0]?.status
						: undefined;
					const status = cursor
						? "more"
						: remoteStatus === "disabled"
							? "disabled"
							: r.savedLimited
								? "partial"
								: "complete";
					results.set(machineId, {
						machineId,
						machine,
						status,
						cursor,
						hits: r.hits.slice(0, limit),
						agents: r.agents.slice(0, limit),
					});
				} catch (error) {
					// An expired cursor cannot be continued on the home machine.
					results.set(
						machineId,
						error instanceof RpcError && error.code === "bad_cursor"
							? { machineId, machine, status: "partial" }
							: unavailable,
					);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(8, peers.length) }, scan));
		for (const [id, prior] of byId)
			if (
				!this.state.peers.has(id) &&
				(prior.status === "more" || prior.cursor)
			)
				results.set(id, {
					machineId: id,
					machine: prior.machine,
					status: "unavailable",
				});
		return [...results.values()].sort((a, b) =>
			a.machine.localeCompare(b.machine),
		);
	}

	/** Message search on every reachable peer, each over its own agents. */
	async searchMessages(q: string, limit: number, as?: Principal) {
		const peers = [...this.state.peers.values()].filter(
			(p) => p.link === "tailnet",
		);
		const answers: { machineId: string; hits: MessageHit[] }[] = [];
		const missing: string[] = [];
		await Promise.all(
			peers.map(async (peer) => {
				try {
					const r = await this.act(
						`${peer.machineId}/`,
						{ op: "search.messages", q, limit },
						as,
						this.iv.askTimeoutMs,
					);
					if (!Array.isArray(r.hits)) throw new Error("no answer");
					answers.push({
						machineId: peer.machineId,
						hits: r.hits as MessageHit[],
					});
				} catch (e) {
					// An older node has no message search: it is not missing.
					if (
						e instanceof RpcError &&
						(e.code === "unsupported" || e.code === "bad_request")
					)
						return;
					missing.push(peer.name);
				}
			}),
		);
		return { answers, missing };
	}

	/** Message search in one remote agent's transcript, on its home node. */
	async searchAgentMessages(
		address: string,
		q: string,
		limit: number,
		as?: Principal,
		cursor?: string,
	): Promise<{
		hits: MessageHit[];
		nextCursor?: string;
		legacyRange?: true;
	}> {
		const agent = address.slice(address.indexOf("/") + 1);
		const r = await this.act(
			address,
			{ op: "search.messages", q, limit, agent, ...(cursor && { cursor }) },
			as,
		);
		if (!Array.isArray(r.hits)) throw new RpcError("unreachable", "no answer");
		const hits = r.hits as MessageHit[];
		const known = this.get(address);
		if (isLocalSubagentId(agent) ? r.childRange !== true : r.rootRange !== true)
			return !known || known.status === "gone" || isLocalSubagentId(agent)
				? { hits, legacyRange: true }
				: { hits };
		const next = r.nextCursor;
		if (next === undefined) return { hits };
		if (
			typeof next !== "string" ||
			next === cursor ||
			!/^[A-Za-z0-9_-]{1,4096}$/.test(next)
		)
			throw new RpcError(
				"unreachable",
				"Invalid transcript search continuation from peer",
			);
		return { hits, nextCursor: next };
	}

	/** Relayed Stop, step 1: the agent's home node issues a challenge for this Stop. */
	async stopOptions(address: string, as: Principal): Promise<unknown> {
		if (as.kind !== "human")
			throw new RpcError(
				"forbidden",
				"only the human operator stops agents on other machines",
			);
		const localId = address.slice(address.indexOf("/") + 1);
		const r = await this.act(
			address,
			{ op: "stop.options", agent: localId },
			as,
		);
		return r.options;
	}

	/** Relayed Stop, step 2: the browser's assertion, verified by the home node. */
	async stopAgent(
		address: string,
		as: Principal,
		assertion?: unknown,
	): Promise<unknown> {
		if (as.kind !== "human")
			throw new RpcError(
				"forbidden",
				"only the human operator stops agents on other machines",
			);
		if (assertion === undefined)
			throw new RpcError(
				"session_required",
				"stopping an agent on another machine needs Face ID / Touch ID for that Stop",
			);
		const localId = address.slice(address.indexOf("/") + 1);
		const r = await this.act(
			address,
			{ op: "stop", agent: localId, assertion },
			as,
		);
		return r.result;
	}

	/** Relayed acting op, step 1: the home node's challenge for this exact act. */
	async actingOptions(
		machineId: string,
		act: RelayedAct,
		as: Principal,
	): Promise<unknown> {
		const r = await this.act(
			`${machineId}/`,
			{
				op: "acting.options",
				name: act.op,
				agent: act.agent,
				params: act.params,
			},
			as,
		);
		return r.options;
	}

	/** Relayed acting op, step 2: the home node verifies the assertion, then runs it. */
	async acting(
		machineId: string,
		act: RelayedAct & { assertion: unknown },
		as: Principal,
	): Promise<unknown> {
		const r = await this.act(
			`${machineId}/`,
			{
				op: "acting.run",
				name: act.op,
				agent: act.agent,
				params: act.params,
				assertion: act.assertion,
			},
			as,
			// Commit hooks, a push or `gh pr create` can run for minutes; timing out
			// here would report "unreachable" after the work succeeded.
			ACTING_RUN_TIMEOUT_MS,
		);
		return r.result;
	}

	/** A launch read on a machine's home node (src/service/launch.ts). */
	async launchRead(
		machineId: string,
		req: LaunchRead,
		as: Principal,
	): Promise<unknown> {
		const r = await this.act(`${machineId}/`, req, as);
		return r.result;
	}

	/** `agents.inspect` for a remote agent, read on its home node. */
	async inspect(
		address: string,
		input: InspectInput,
		as: Principal,
	): Promise<RemoteAnswer> {
		const r = await this.act(
			address,
			{
				op: "agents.inspect",
				agent: address.slice(address.indexOf("/") + 1),
				input: { ...input },
			},
			as,
			60_000,
		);
		return {
			result: r.result as RemoteAnswer["result"],
			...(typeof r.token === "string" ? { token: r.token } : {}),
			...(Array.isArray(r.parts)
				? { parts: r.parts as RemoteAnswer["parts"] }
				: {}),
			...(typeof r.note === "string" ? { note: r.note } : {}),
		};
	}

	/** One part frame of a remote `view=files` answer. */
	async inspectPart(
		address: string,
		token: string,
		name: string,
		offset: number,
		as: Principal,
	): Promise<{ data: string; bytes: number }> {
		const r = await this.act(
			address,
			{
				op: "agents.inspect.part",
				agent: address.slice(address.indexOf("/") + 1),
				token,
				name,
				offset,
			},
			as,
			60_000,
		);
		return { data: String(r.data ?? ""), bytes: Number(r.bytes) || 0 };
	}

	/** A remote agent's git status or PR, read on its home node. */
	async gitRead(
		address: string,
		what: "status" | "pr",
		as?: Principal,
	): Promise<unknown> {
		const slash = address.indexOf("/");
		const r = await this.act(
			address,
			{ op: "git.read", agent: address.slice(slash + 1), what },
			as,
			// gh asks GitHub: slower than a local read.
			40_000,
		);
		return what === "pr" ? r.pr : r.status;
	}

	/** A remote agent's issue card, read on its home node. */
	async issueRead(address: string, as?: Principal): Promise<unknown> {
		const slash = address.indexOf("/");
		const r = await this.act(
			address,
			{ op: "issue.read", agent: address.slice(slash + 1) },
			as,
			// gh asks GitHub: slower than a local read.
			40_000,
		);
		return r.issue;
	}

	/** A remote agent's PR review, or one file's patch, read on its home node. */
	async gitReview(
		address: string,
		path: string | null,
		as?: Principal,
	): Promise<unknown> {
		const slash = address.indexOf("/");
		const r = await this.act(
			address,
			{
				op: "git.review",
				agent: address.slice(slash + 1),
				...(path !== null ? { path } : {}),
			},
			as,
			60_000,
		);
		return path !== null ? r.patch : r.review;
	}

	/** Remote agents' queues, read and changed on their home node (src/service/queue.ts). */
	readonly queue: RemoteQueue = {
		list: async (address, as) => {
			const slash = address.indexOf("/");
			const machineId = address.slice(0, slash);
			const r = await this.act(
				address,
				{ op: "queue.list", agent: address.slice(slash + 1) },
				as,
			);
			return queueItemsFrom(r.items, machineId, address);
		},
		act: async (address, req, as) => {
			const slash = address.indexOf("/");
			const r = await this.act(
				address,
				{ op: "queue.act", agent: address.slice(slash + 1), ...req },
				as,
			);
			return (r.receipt as Receipt | null) ?? null;
		},
		wake: (machineId) => {
			this.service.store.outboxWake(machineId, Date.now());
			this.flushSafe(machineId);
		},
	};

	/** A linked machine's id, by id or name. */
	machineIdOf(machine: string): string | null {
		if (this.state.peers.has(machine)) return machine;
		for (const p of this.state.peers.values())
			if (p.name === machine) return p.machineId;
		return null;
	}

	machines(): PoolMachine[] {
		const now = Date.now();
		return [...this.state.peers.values()].map((p) =>
			this.state.machine(p, now),
		);
	}

	machine(machineId: string): PoolMachine | undefined {
		const peer = this.state.peers.get(machineId);
		return peer ? this.state.machine(peer) : undefined;
	}

	version(): number {
		return this.state.version();
	}

	sender(id: string, fromName: string): Agent | null {
		const slash = id.indexOf("/");
		if (slash <= 0) return null;
		const machineId = id.slice(0, slash);
		return {
			id,
			name: fromName,
			harness: "unknown",
			sessionId: null,
			pid: null,
			cwd: null,
			project: null,
			branch: null,
			machine: this.state.peers.get(machineId)?.name ?? machineId,
			tags: [],
			status: "unknown",
			model: null,
			activity: null,
			inbound: "accept",
			registered: false,
			reach: "pull",
			lastSeen: 0,
			createdAt: 0,
			meta: { machineId, localId: id.slice(slash + 1) },
		};
	}

	enqueue(
		machineId: string,
		message: Message,
		sender: Agent,
		fromUser: boolean,
		targets: Agent[],
	): Pick<Receipt, "state" | "detail" | "via"> {
		const peer = this.state.peers.get(machineId);
		const teamOperator = peer && this.teamOperator(peer);
		if (teamOperator && (fromUser || sender.id === "cli:operator"))
			return {
				state: "refused",
				via: "pool",
				detail:
					"Open the shared session on its home server to send as an operator.",
			};
		const now = Date.now();
		this.service.store.outboxAdd(
			machineId,
			message.id,
			targets.map((t) => t.meta.localId ?? t.id.slice(t.id.indexOf("/") + 1)),
			now,
			now + this.iv.outboxExpiryMs,
			JSON.stringify({
				...this.senderFrame(sender, fromUser),
				teamOperator,
				targetRevisions: Object.fromEntries(
					targets
						.filter((t) => t.shared)
						.map((t) => [t.meta.localId, t.sharedRevision]),
				),
			}),
		);
		setImmediate(() => this.flushSafe(machineId));
		return {
			state: "queued",
			via: "pool",
			detail: this.waiting(this.state.peers.get(machineId), machineId),
		};
	}

	private senderFrame(sender: Agent, fromUser: boolean): FedSender {
		if (fromUser && sender.id.startsWith("user:"))
			return {
				kind: "user",
				login: sender.id.slice("user:".length),
				node: sender.machine ?? this.service.machine,
			};
		return {
			kind: "agent",
			id: sender.id,
			name: sender.name,
			harness: sender.harness,
			project: sender.project,
		};
	}

	/** The receipt detail for a message waiting on a peer. */
	private waiting(peer: Peer | undefined, machineId: string): string {
		if (!peer) return `waiting, ${machineId} is offline`;
		switch (peer.link) {
			case "tailnet":
				return `sending to ${peer.name}`;
			case "asleep":
				return `waiting, ${peer.name} is asleep`;
			case "upgrade":
				return `waiting: ${upgradeReason(peer, this.service.machine, this.protocol)}`;
			default:
				return `waiting, ${peer.name} is offline`;
		}
	}

	// --- Requests to peers ---

	/** One request to a peer's `/fed/v1`, with the protocol header and a timeout. */
	request(
		node: TailnetNode,
		path: string,
		init: RequestInit & {
			version?: number | null;
			stream?: boolean;
			timeoutMs?: number;
		} = {},
	): Promise<Response> {
		if (!this.personalPeer(node) && !this.teamPeer(node))
			throw new RpcError("forbidden", "Peer is no longer admitted");
		if (
			this.teamPeer(node) &&
			!["/fed/v1/hello", "/fed/v1/stream", "/fed/v1/frames"].includes(
				path.split("?")[0]!,
			)
		)
			throw new RpcError(
				"forbidden",
				"Open the shared session on its home server",
			);
		const { version, stream, timeoutMs, ...rest } = init;
		const signals = [rest.signal].filter((s): s is AbortSignal => Boolean(s));
		if (!stream)
			signals.push(AbortSignal.timeout(timeoutMs ?? this.iv.requestTimeoutMs));
		return this.tailnet.fetch(node, path, {
			...rest,
			signal:
				signals.length > 1 ? AbortSignal.any(signals) : (signals[0] ?? null),
			headers: {
				...(rest.body ? { "Content-Type": "application/json" } : {}),
				[FED_HEADER]: String(version ?? this.protocol[1]),
				[FED_PORT_HEADER]: String(this.port),
				...(rest.headers as Record<string, string> | undefined),
			},
		});
	}

	/** Posts up frames to a linked peer; one result per frame. */
	async post(
		peer: Peer,
		frames: UpFrame[],
		timeoutMs?: number,
	): Promise<FrameResult[]> {
		if (this.teamPeer(peer.node) && frames.some((f) => f.type === "act"))
			throw new RpcError(
				"forbidden",
				"Use the shared session on its home server",
			);
		const res = await this.request(peer.node, "/fed/v1/frames", {
			method: "POST",
			body: JSON.stringify({ frames }),
			version: peer.version,
			...(timeoutMs ? { timeoutMs } : {}),
		});
		if (res.status === 426) {
			await res.body?.cancel();
			this.state.setLink(peer, "upgrade");
			throw new Error(upgradeReason(peer, this.service.machine, this.protocol));
		}
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(
				`${peer.name} answered ${res.status}: ${text.slice(0, 200)}`,
			);
		}
		const body = (await res.json()) as { results?: unknown };
		if (!Array.isArray(body.results) || body.results.length !== frames.length)
			throw new Error(`${peer.name} answered with a malformed batch`);
		return body.results as FrameResult[];
	}

	/** A forwarded action for a remote agent's home node. */
	async act(
		address: string,
		action: FedAction,
		as?: Principal,
		timeoutMs?: number,
	) {
		const slash = address.indexOf("/");
		const peer = this.state.peers.get(address.slice(0, slash));
		if (!peer) throw new RpcError("not_found", `no agent ${address}`);
		if (peer.link !== "tailnet")
			throw new RpcError(
				"unreachable",
				this.state.machine(peer).reason ?? `${peer.name} is offline`,
			);
		// The true originator travels with the action; the home node applies it.
		const principal: FedOrigin =
			as?.kind === "human"
				? {
						kind: "user",
						login: as.login,
						node: as.node,
					}
				: {
						kind: as?.kind === "agent" ? "agent" : "operator",
						node: this.service.machine,
					};
		let results: FrameResult[];
		try {
			results = await this.post(
				peer,
				[{ type: "act", as: principal, action }],
				timeoutMs,
			);
		} catch (e) {
			throw new RpcError("unreachable", (e as Error).message);
		}
		const r = results[0];
		if (!r || typeof r !== "object")
			throw new RpcError("unreachable", `${peer.name} sent no answer`);
		if (!r.ok) throw new RpcError(r.code, r.message);
		return r;
	}

	// --- Discovery ---

	/** Reads the tailnet and probes pool nodes that are new, back, or due. */
	discover(): Promise<void> {
		if (this.discovering) return this.discovering;
		this.discovering = this.discoverOnce().finally(() => {
			this.discovering = null;
		});
		return this.discovering;
	}

	private personalPeer(node: TailnetNode): boolean {
		return (
			this.members.admits(node, this.owner, this.ownerId) &&
			(node.tags.length > 0 ||
				(!!this.owner && isOwner(node, this.owner, this.ownerId)))
		);
	}

	private teamPeer(node: TailnetNode): boolean {
		return (
			!this.personalPeer(node) &&
			this.members.entry(node.nodeId)?.verdict !== "deny" &&
			!!this.sharedOperator(node)
		);
	}

	private teamOperator(peer: Peer) {
		return this.teamPeer(peer.node) ? this.sharedOperator(peer.node) : null;
	}

	private peerFeed(peer: Peer) {
		if (this.personalPeer(peer.node)) return this.feed;
		if (this.teamPeer(peer.node)) return this.teamFeed;
		throw new RpcError("forbidden", "Peer is no longer admitted");
	}

	private admitsPeer(peer: Peer, who: Identity) {
		if (
			this.state.peers.get(peer.machineId) !== peer ||
			!this.owner ||
			peer.node.nodeId !== who.nodeId ||
			peer.node.login !== who.login ||
			(peer.node.userId && peer.node.userId !== who.userId)
		)
			return false;
		if (this.personalPeer(peer.node))
			return this.members.admitsCaller(who, this.owner, this.ownerId);
		return (
			this.teamPeer(peer.node) &&
			this.features.includes(SHARED_SESSIONS) &&
			this.features.includes(REPLY_REFS) &&
			!!who.sharedOperator &&
			this.sharedOperator(peer.node) === who.sharedOperator &&
			!!peer.hello?.features.includes(SHARED_SESSIONS) &&
			!!peer.hello.features.includes(REPLY_REFS)
		);
	}

	private async discoverOnce() {
		if (this.stopped) return;
		const st = await this.tailnet.status();
		if (!st || this.stopped) return;
		this.self = st.self;
		this.owner ??= st.self.ownerLogin;
		// The owner's own node names the owner's user id.
		if (
			!this.ownerId &&
			st.self.ownerLogin &&
			st.self.userId &&
			this.owner?.toLowerCase() === st.self.ownerLogin.toLowerCase()
		)
			this.ownerId = st.self.userId;
		const now = Date.now();
		const seen = new Set<string>();
		const probes: TailnetNode[] = [];
		for (const node of st.peers) {
			if (node.nodeId === st.self.nodeId) continue;
			const known = this.state.byNode.get(node.nodeId);
			let peer = known ? this.state.peers.get(known) : undefined;
			if (
				peer &&
				(this.personalPeer(peer.node) !== this.personalPeer(node) ||
					this.sharedOperator(peer.node) !== this.sharedOperator(node))
			) {
				this.state.remove(peer.machineId);
				peer = undefined;
			}
			if (!this.personalPeer(node) && !this.teamPeer(node)) {
				if (peer) this.state.remove(peer.machineId);
				continue;
			}
			seen.add(node.nodeId);
			if (peer) peer.node = { ...node, port: peer.node.port };
			if (!node.online) {
				if (peer) this.down(peer, "asleep");
				continue;
			}
			const backoff = this.probeBackoff.get(node.nodeId);
			if (backoff && backoff.until > now) continue;
			if (
				!peer ||
				peer.hello === null ||
				peer.link === "asleep" ||
				(peer.link === "daemon-down" &&
					now - peer.probedAt > this.iv.heartbeatMs) ||
				now - peer.probedAt > this.iv.reprobeMs
			)
				// A known peer's node carries the port it was bound on.
				probes.push(peer ? peer.node : node);
		}
		// A known peer that left the tailnet listing (removed, or another user now) sleeps.
		for (const peer of this.state.peers.values())
			if (!seen.has(peer.node.nodeId)) this.down(peer, "asleep");
		this.recheckServed();
		for (let i = 0; i < probes.length; i += 32)
			await Promise.all(probes.slice(i, i + 32).map((n) => this.probe(n)));
	}

	/** Asks a node who it is (`/fed/v1/hello`); links it when the protocols overlap. */
	probe(node: TailnetNode, hint?: number): Promise<Peer | null> {
		if (this.stopped) return Promise.resolve(null);
		const running = this.probing.get(node.nodeId);
		if (running) return running;
		const p = this.probeOnce(node, hint).finally(() =>
			this.probing.delete(node.nodeId),
		);
		this.probing.set(node.nodeId, p);
		return p;
	}

	private async probeOnce(
		node: TailnetNode,
		hint?: number,
	): Promise<Peer | null> {
		let hello: FedHello | null = null;
		// Where its pulsar may listen: what it told us, what it served on
		// before, our own port, the default.
		const ports = [
			...new Set(
				// The port bound before, ours, the default; a caller's hint last,
				// so its real daemon (not a process on another port) binds first.
				[node.port, this.port, DEFAULT_FED_PORT, hint].filter(
					(p): p is number => typeof p === "number",
				),
			),
		];
		try {
			let last: unknown = null;
			for (const port of ports) {
				try {
					const res = await this.request({ ...node, port }, "/fed/v1/hello", {
						signal: this.lifetime.signal,
					});
					if (this.stopped || !res.ok) {
						await res.body?.cancel();
						if (this.stopped) return null;
						throw new Error(`hello answered ${res.status}`);
					}
					hello = parseHello(await res.json(), node.name);
					if (this.stopped) return null;
					if (!hello) throw new Error("malformed hello");
					// The port that answered, never the hello's word for it.
					node = { ...node, port };
					break;
				} catch (e) {
					if (this.stopped) return null;
					last = e;
				}
			}
			if (!hello) throw last ?? new Error("no answer");
		} catch (e) {
			const prev = this.probeBackoff.get(node.nodeId);
			const n = (prev?.n ?? 0) + 1;
			this.probeBackoff.set(node.nodeId, {
				n,
				until:
					Date.now() + Math.min(this.iv.discoverMs * 2 ** (n - 1), 30 * 60_000),
			});
			const known = this.state.byNode.get(node.nodeId);
			const peer = known ? this.state.peers.get(known) : undefined;
			if (peer) {
				peer.probedAt = Date.now();
				this.down(peer, node.online ? "daemon-down" : "asleep");
			}
			this.log(`no Pulsar on ${node.name}: ${(e as Error).message}`);
			return null;
		}
		this.probeBackoff.delete(node.nodeId);
		if (hello.machineId === this.machineId) return null;
		if (
			this.teamPeer(node) &&
			(!hello.features.includes(SHARED_SESSIONS) ||
				!hello.features.includes(REPLY_REFS))
		) {
			const known = this.state.byNode.get(node.nodeId);
			if (known) this.state.remove(known);
			return null;
		}
		// A peer's machine name is its Tailscale name, not what its hello says.
		hello = { ...hello, name: node.name };
		if (this.claimsAnother(node, hello)) return null;
		if (this.portMoved(node, hello)) return null;
		// The node now runs a new pulsar (reinstalled): its old id is dropped,
		// and the user hears of it (a process there could pose as a fresh
		// install while the daemon is down).
		const previous =
			this.state.byNode.get(node.nodeId) ??
			this.service.store.peers().find((p) => p.node === node.nodeId)?.machineId;
		if (previous && previous !== hello.machineId) {
			this.forgetBinding(previous);
			this.reinstalled(node, previous, hello.machineId);
		}
		const version = negotiate(this.protocol, hello.fedProtocol);
		const isNew = !this.state.peers.has(hello.machineId);
		const peer = this.state.upsert(node, hello, version);
		if (isNew)
			this.service.store.audit({
				at: Date.now(),
				principal: `node:${node.nodeId}`,
				op: "fed.link",
				target: hello.machineId,
				detail: JSON.stringify({ name: hello.name, node: node.name }),
				ok: true,
			});
		peer.probedAt = Date.now();
		try {
			this.service.store.savePeer(
				{
					machineId: peer.machineId,
					name: peer.name,
					node: node.nodeId,
					dnsName: node.dnsName,
					allowed: node.tags.length > 0,
					pulsarVersion: hello.pulsarVersion,
					fedProtocol: hello.fedProtocol,
					lastSeen: Date.now(),
					port: node.port ?? DEFAULT_FED_PORT,
				},
				Date.now(),
			);
		} catch (e) {
			// The store closed (shutting down): the peer is remembered next time.
			this.log(`could not save ${peer.name}: ${(e as Error).message}`);
		}
		if (version === null) {
			peer.stream?.abort();
			this.state.setLink(peer, "upgrade");
			this.log(
				`${peer.name}: ${upgradeReason(peer, this.service.machine, this.protocol)}`,
			);
		} else {
			this.heard(peer);
			peer.nextHeartbeat = 0;
		}
		return peer;
	}

	/**
	 * A machine id is bound to the node that first linked with it (by its
	 * Tailscale stable id), here and in the `peers` table. A hello from
	 * another node claiming it is refused, audited and announced; only
	 * `pulsar mesh forget` frees the id.
	 */
	private claimsAnother(node: TailnetNode, hello: FedHello): boolean {
		const held = this.state.peers.get(hello.machineId)?.node.nodeId;
		const stored = this.service.store
			.peers()
			.find((p) => p.machineId === hello.machineId)?.node;
		const bound = held ?? stored ?? null;
		if (!bound || bound === node.nodeId) return false;
		const name =
			this.state.peers.get(hello.machineId)?.name ??
			this.service.store.peers().find((p) => p.machineId === hello.machineId)
				?.name ??
			hello.machineId;
		this.probeBackoff.set(node.nodeId, {
			n: 1,
			until: Date.now() + this.iv.reprobeMs,
		});
		const key = `${node.nodeId}>${hello.machineId}`;
		const last = this.conflicts.get(key) ?? 0;
		this.log(`${node.name} claimed the machine id of ${name}; refused`);
		if (Date.now() - last > 3600_000) {
			this.conflicts.set(key, Date.now());
			this.service.store.audit({
				at: Date.now(),
				principal: `node:${node.nodeId}`,
				op: "fed.conflict",
				target: hello.machineId,
				detail: JSON.stringify({ claimedBy: node.name, boundTo: bound, name }),
				ok: false,
			});
			this.service.events.emit("security", {
				kind: "pool-conflict",
				message: `${clean(node.name, 100)} claimed to be ${clean(name, 100)} and was refused. If ${clean(name, 100)} was reinstalled on that node, run \`pulsar mesh forget ${clean(name, 100)}\` on ${this.service.machine}.`,
				node: this.service.machine,
				at: Date.now(),
			});
		}
		return true;
	}

	/**
	 * The relying party for a ceremony relayed through `link`: this tailnet's
	 * shared RP id, and the one exact origin of that peer's app (its MagicDNS
	 * name from Tailscale and its bound port), never a frame's word.
	 */
	rpFor(link: Peer): { rpId: string; origins: string[] } {
		const port = link.node.port ?? DEFAULT_FED_PORT;
		return {
			rpId: this.rpId(),
			origins: [
				`https://${link.node.dnsName}${port === 443 ? "" : `:${port}`}`,
			],
		};
	}

	/** This tailnet's WebAuthn RP id (its registrable domain). */
	rpId(): string {
		if (this.rpIdOverride) return this.rpIdOverride;
		const name = this.self?.dnsName;
		if (!name)
			throw new RpcError("unavailable", "this node has no tailnet name yet");
		return tailnetRpId(name);
	}

	/**
	 * A peer's app port is bound at first link, like its machine id: a known
	 * node answering on another port is refused, audited and announced (a
	 * process on that machine could serve its own app there and collect
	 * passkey ceremonies for its origin). `pulsar mesh forget` rebinds.
	 */
	private portMoved(node: TailnetNode, hello: FedHello): boolean {
		// Bound per Tailscale node, not per machine id: a new id (a "reinstall")
		// does not free the port.
		const stored = this.service.store
			.peers()
			.find((p) => p.node === node.nodeId)?.port;
		const now = node.port ?? DEFAULT_FED_PORT;
		if (stored === null || stored === undefined || stored === now) return false;
		this.probeBackoff.set(node.nodeId, {
			n: 1,
			until: Date.now() + this.iv.reprobeMs,
		});
		this.log(
			`${node.name} answered on port ${now}, bound to ${stored}; refused`,
		);
		const key = `${node.nodeId}:${now}`;
		if (Date.now() - (this.conflicts.get(key) ?? 0) > 3600_000) {
			this.conflicts.set(key, Date.now());
			this.service.store.audit({
				at: Date.now(),
				principal: `node:${node.nodeId}`,
				op: "fed.port",
				target: hello.machineId,
				detail: JSON.stringify({ name: node.name, bound: stored, seen: now }),
				ok: false,
			});
			this.service.events.emit("security", {
				kind: "pool-conflict",
				message: `${clean(node.name, 100)} answered on port ${now}, not its port ${stored}, and was refused. If you moved pulsar on ${clean(node.name, 100)} to another port, run \`pulsar mesh forget ${clean(node.name, 100)}\` on ${this.service.machine}.`,
				node: this.service.machine,
				at: Date.now(),
			});
		}
		return true;
	}

	/** A known node now answers with another machine id: audited and announced. */
	private reinstalled(node: TailnetNode, previous: string, next: string) {
		const name = clean(node.name, 100);
		this.log(`${node.name} runs a new Pulsar (${previous} → ${next})`);
		this.service.store.audit({
			at: Date.now(),
			principal: `node:${node.nodeId}`,
			op: "fed.reinstall",
			target: next,
			detail: JSON.stringify({ name: node.name, previous }),
			ok: true,
		});
		this.service.events.emit("security", {
			kind: "pool-reinstall",
			message: `${name} now runs a new Pulsar install (new machine id). If you did not reinstall Pulsar on ${name}, check that machine.`,
			node: this.service.machine,
			at: Date.now(),
		});
	}

	/** Drops a peer and its stored binding. */
	private forgetBinding(machineId: string) {
		this.state.remove(machineId);
		try {
			this.service.store.removePeer(machineId);
		} catch {}
	}

	/** The peer answered (or called): it is linked; anything queued for it goes now. */
	private heard(peer: Peer) {
		peer.lastHeard = Date.now();
		peer.failures = 0;
		peer.nextHeartbeat = peer.lastHeard + jitter(this.iv.heartbeatMs);
		if (peer.version === null) return;
		if (this.state.setLink(peer, "tailnet")) {
			this.service.store.outboxWake(peer.machineId, Date.now());
			setImmediate(() => this.flushSafe(peer.machineId));
		}
	}

	private down(peer: Peer, link: "asleep" | "daemon-down") {
		if (peer.link === "upgrade" && peer.version === null) return;
		peer.stream?.abort();
		peer.stream = null;
		if (peer.agents.size && this.teamPeer(peer.node))
			this.state.clearAgents(peer);
		if (!this.state.setLink(peer, link)) return;
		// Receipts of what waits for it now say why.
		for (const e of this.service.store.outboxFor(peer.machineId))
			markWaiting(this.outboxCtx, peer, e.messageId, e.targetIds);
	}

	private failed(peer: Peer) {
		peer.failures++;
		if (peer.failures >= this.iv.missed)
			this.down(peer, peer.node.online ? "daemon-down" : "asleep");
	}

	// --- Heartbeats, digests and registry streams ---

	private tick() {
		if (this.stopped) return;
		this.feed.tick();
		if ([...this.state.peers.values()].some((p) => this.teamPeer(p.node)))
			this.teamFeed.tick();
		const now = Date.now();
		for (const peer of this.state.peers.values()) {
			if (peer.version === null || peer.link === "asleep") continue;
			if (
				peer.link === "tailnet" &&
				now - peer.lastHeard > this.iv.heartbeatMs * this.iv.missed
			)
				this.down(peer, peer.node.online ? "daemon-down" : "asleep");
			if (now >= peer.nextHeartbeat && !peer.beating)
				this.heartbeat(peer).catch(() => {});
			if (peer.stream && now - peer.lastDelta > this.iv.linkIdleMs) {
				peer.stream.abort();
				peer.stream = null;
			}
		}
	}

	/** One gossip exchange: our digest up, theirs back; a stale copy pulls. */
	private async heartbeat(peer: Peer) {
		peer.beating = true;
		peer.nextHeartbeat = Date.now() + jitter(this.iv.heartbeatMs);
		try {
			const [r] = await this.post(peer, [
				{ type: "digest", digest: this.peerFeed(peer).digest(this.machineId) },
			]);
			if (!r?.ok) throw new Error(r ? r.message : "no answer");
			this.heard(peer);
			this.gossip(peer, r.digest as Digest);
		} catch (e) {
			if (peer.link !== "upgrade") this.failed(peer);
			this.log(`heartbeat to ${peer.name} failed: ${(e as Error).message}`);
		} finally {
			peer.beating = false;
		}
	}

	/** A peer's digest: pull its agents when our copy is behind. */
	private gossip(peer: Peer, digest: Digest | undefined) {
		if (!digest || digest.machineId !== peer.machineId) return;
		peer.digest = digest;
		if (digest.bootId !== peer.bootId || digest.seq !== peer.seq)
			this.openStream(peer);
	}

	/** Opens the registry stream from a peer (snapshot or replayed deltas, then live deltas). */
	openStream(peer: Peer) {
		if (peer.stream || peer.link !== "tailnet" || this.stopped) return;
		// A gap timer or a late heartbeat can hold a peer the pool since removed.
		if (this.state.peers.get(peer.machineId) !== peer) return;
		const ac = new AbortController();
		peer.stream = ac;
		peer.lastDelta = Date.now();
		const since = peer.bootId
			? `?since=${encodeURIComponent(`${peer.bootId}:${peer.seq}`)}`
			: "";
		void (async () => {
			try {
				const res = await this.request(peer.node, `/fed/v1/stream${since}`, {
					signal: ac.signal,
					stream: true,
					version: peer.version,
				});
				if (!res.ok || !res.body) {
					await res.body?.cancel();
					throw new Error(`stream answered ${res.status}`);
				}
				await readSse(
					res.body,
					(event, data) => this.onDown(peer, ac, event, data),
					ac.signal,
				);
			} catch (e) {
				if (!ac.signal.aborted) {
					this.log(`stream from ${peer.name} ended: ${(e as Error).message}`);
					this.failed(peer);
				}
			} finally {
				if (peer.stream === ac) {
					peer.stream = null;
					// The peer ended it (a restart, a deploy): compare digests soon
					// rather than a whole heartbeat later; jittered so a pool-wide
					// restart does not stampede.
					if (!ac.signal.aborted)
						peer.nextHeartbeat = Math.min(
							peer.nextHeartbeat,
							Date.now() + jitter(Math.min(1000, this.iv.heartbeatMs)),
						);
				}
			}
		})();
	}

	private onDown(peer: Peer, ac: AbortController, event: string, data: string) {
		if (peer.stream !== ac) return;
		let frame: Record<string, unknown>;
		try {
			frame = JSON.parse(data) as Record<string, unknown>;
		} catch {
			return;
		}
		if (this.teamPeer(peer.node)) {
			// A team peer can publish its own shared agents. Approval and child events are private-pool features.
			for (const field of ["agents", "upserts"]) {
				const rows = frame[field];
				if (Array.isArray(rows))
					frame[field] = rows
						.filter(
							(row) =>
								row?.shared === true &&
								Number.isSafeInteger(row.sharedRevision) &&
								row.sharedRevision > 0,
						)
						.map(({ approvals, childStatuses, turn, ...row }) => row);
			}
		}
		const bootId = String(frame.bootId ?? "");
		const seq = Number(frame.seq);
		if (event === "snapshot" && Array.isArray(frame.agents)) {
			this.state.snapshot(peer, bootId, seq, frame.agents);
		} else if (event === "delta") {
			const r = this.state.delta(
				peer,
				bootId,
				seq,
				Array.isArray(frame.upserts) ? frame.upserts : [],
				Array.isArray(frame.removes) ? frame.removes : [],
			);
			if (r === false) {
				// A gap (missed deltas, or the peer restarted): start over from a snapshot.
				ac.abort();
				peer.stream = null;
				peer.bootId = null;
				// Backs off when gaps repeat, so a peer can't force snapshot storms.
				const n = (this.gaps.get(peer.machineId) ?? 0) + 1;
				this.gaps.set(peer.machineId, n);
				const t = setTimeout(
					() => {
						this.reconnectTimers.delete(t);
						this.openStream(peer);
					},
					n <= 1 ? 0 : Math.min(500 * 2 ** (n - 2), 30_000),
				);
				t.unref?.();
				this.reconnectTimers.add(t);
				return;
			}
			this.gaps.delete(peer.machineId);
		} else return;
		peer.lastDelta = Date.now();
		this.heard(peer);
	}

	// --- Outbox ---

	private readonly outboxState: {
		sendingReceipts: boolean;
		aliasSecret?: string;
	} = { sendingReceipts: false };

	private get outboxCtx() {
		return {
			service: this.service,
			state: this.state,
			stopped: this.stopped,
			stateRef: this.outboxState,
			log: (line: string) => this.log(line),
			post: (peer: Peer, frames: UpFrame[], timeoutMs?: number) =>
				this.post(peer, frames, timeoutMs),
			heard: (peer: Peer) => this.heard(peer),
			failed: (peer: Peer) => this.failed(peer),
			sender: (id: string, fromName: string) => this.sender(id, fromName),
			waiting: (peer: Peer | undefined, machineId: string) =>
				this.waiting(peer, machineId),
			personalPeer: (node: TailnetNode) => this.personalPeer(node),
			teamPeer: (node: TailnetNode) => this.teamPeer(node),
			teamOperator: (peer: Peer) => this.teamOperator(peer),
			peerHas: (machineId: string, feature: string) =>
				this.peerHas(machineId, feature),
			readyReceipt: (peer: string, receipt: Receipt) =>
				this.readyReceipt(peer, receipt),
		};
	}

	private outboxTick() {
		outboxTick(this.outboxCtx);
	}

	private flushSafe(machineId: string) {
		flushSafe(this.outboxCtx, machineId);
	}

	async flush(machineId: string) {
		return flush(this.outboxCtx, machineId);
	}

	private returnAlias(peer: string, thread: string, sender: string) {
		return returnAlias(this.outboxCtx, peer, thread, sender);
	}

	private peerHas(machineId: string, feature: string): boolean {
		return (
			this.state.peers.get(machineId)?.hello?.features.includes(feature) ??
			false
		);
	}

	private readyReceipt(peer: string, receipt: Receipt) {
		return readyReceipt(this.outboxCtx, peer, receipt);
	}

	private async receiptTick() {
		return receiptTick(this.outboxCtx);
	}

	// --- Serving /fed/v1 ---

	/**
	 * Serves one `/fed/v1` request. `who` is the connection's tailnet
	 * identity (whois on the remote address); only nodes of the pool owner
	 * and allowed tagged nodes get past it, as a `peer` principal.
	 */
	async handle(req: Request, who: Identity | null): Promise<Response> {
		const url = new URL(req.url);
		const path = url.pathname;
		if (!who)
			return refuse(
				403,
				"not_identified",
				"could not identify this connection",
			);
		const owner = this.owner;
		if (!owner)
			return refuse(
				503,
				"not_ready",
				"this node does not know its pool owner yet",
			);
		if (
			!this.members.admitsCaller(who, owner, this.ownerId) &&
			!(
				who.sharedOperator && this.members.entry(who.nodeId)?.verdict !== "deny"
			)
		)
			return refuse(403, "not_in_pool", `${who.node} is not in this pool`);
		if (path === "/fed/v1/hello" && req.method === "GET") {
			const hello: FedHello = {
				fedProtocol: this.protocol,
				features: this.features,
				pulsarVersion: VERSION,
				machineId: this.machineId,
				name: this.service.machine,
				port: this.port,
			};
			return json(hello);
		}
		const v = Number(req.headers.get(FED_HEADER));
		if (!Number.isInteger(v) || v < this.protocol[0] || v > this.protocol[1])
			return refuse(
				426,
				"upgrade",
				v > this.protocol[1]
					? `upgrade Pulsar on ${this.service.machine}`
					: `upgrade Pulsar on ${who.node}`,
			);
		const peer = await this.peerFor(
			who,
			portOf(req.headers.get(FED_PORT_HEADER)),
		);
		if (!peer || !this.admitsPeer(peer, who))
			return refuse(
				403,
				"unknown_peer",
				`${who.node} has not linked yet; probe it first`,
			);
		const principal: Principal = {
			kind: "peer",
			machineId: peer.machineId,
			node: who.node,
		};
		// The user role (forwarded actions, user-framed messages) comes only
		// from the owner's own nodes, decided by whois here, never by a frame.
		const userCapable = isOwner(who, owner, this.ownerId);

		try {
			if (path === "/fed/v1/frames" && req.method === "POST") {
				const raw = await readCapped(req, MAX_BATCH_BYTES);
				if (raw === null) return refuse(413, "too_large", "batch over 8 MB");
				let frames: unknown;
				try {
					frames = (JSON.parse(raw) as { frames?: unknown }).frames;
				} catch {
					return refuse(400, "bad_request", "the body must be JSON");
				}
				if (!Array.isArray(frames) || frames.length > MAX_BATCH_FRAMES)
					return refuse(
						400,
						"bad_request",
						"`frames` must be an array of at most 500",
					);
				const results: FrameResult[] = [];
				for (const f of frames) {
					if (!this.admitsPeer(peer, who))
						return refuse(403, "forbidden", "Peer access changed");
					results.push(await this.frame(peer, principal, f, userCapable));
				}
				return json({ results });
			}
			if (path === "/fed/v1/stream" && req.method === "GET") {
				authorize(principal, "fed.subscribe");
				this.heard(peer);
				return this.streamResponse(
					url.searchParams.get("since"),
					peer.machineId,
					userCapable,
					who,
				);
			}
			if (path === "/fed/v1/transcript" && req.method === "GET") {
				authorize(principal, "fed.act");
				if (!userCapable)
					throw new RpcError(
						"forbidden",
						`${who.node} is not one of your own nodes; it can't act for you`,
					);
				return await this.transcriptStream(
					url.searchParams,
					peer.machineId,
					who,
				);
			}
			if (path === "/fed/v1/changes" && req.method === "GET") {
				authorize(principal, "fed.act");
				if (!userCapable)
					throw new RpcError(
						"forbidden",
						`${who.node} is not one of your own nodes; it can't act for you`,
					);
				return await this.changesStream(url.searchParams, peer.machineId, who);
			}
		} catch (e) {
			const err =
				e instanceof RpcError
					? e
					: new RpcError("internal", (e as Error).message);
			return refuse(
				err.code === "forbidden"
					? 403
					: err.code === "rate_limited"
						? 429
						: err.code === "not_found"
							? 404
							: 400,
				err.code,
				err.message,
			);
		}
		return refuse(404, "unsupported", `this node does not serve ${path}`);
	}

	/** The peer behind an identity: known by node id, else probed now. */
	private async peerFor(who: Identity, port?: number): Promise<Peer | null> {
		const known = this.state.byNode.get(who.nodeId);
		if (known) return this.state.peers.get(known) ?? null;
		const st = await this.tailnet.status();
		const node = st?.peers.find((n) => n.nodeId === who.nodeId);
		if (!node || !st || (!this.personalPeer(node) && !this.teamPeer(node)))
			return null;
		// One inline probe per node per 10 s: an admitted node with no pulsar
		// answering can't make every request run `tailscale status` and probes.
		const last = this.inlineProbes.get(node.nodeId) ?? 0;
		if (Date.now() - last < 10_000) return null;
		this.inlineProbes.set(node.nodeId, Date.now());
		this.probeBackoff.delete(node.nodeId);
		const peer = await this.probe(node, port);
		return peer?.version != null ? peer : null;
	}

	/** Counts a peer's open streams; refuses one over `cap` (a peer can't hold this node's sockets). */
	private holdStream(key: string, cap: number): () => void {
		const n = this.openStreams.get(key) ?? 0;
		if (n >= cap)
			throw new RpcError("rate_limited", `at most ${cap} open streams`);
		this.openStreams.set(key, n + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const left = (this.openStreams.get(key) ?? 1) - 1;
			if (left <= 0) this.openStreams.delete(key);
			else this.openStreams.set(key, left);
		};
	}

	/** Tracks a served stream until it closes; `recheckServed` may end it first. */
	private serve(
		who: Identity,
		machineId: string,
		asOwner: boolean,
		end: () => void,
	): () => void {
		const peer = this.state.peers.get(machineId);
		const s: ServedStream = {
			who,
			machineId,
			asOwner,
			team: peer ? this.teamPeer(peer.node) : false,
			end,
		};
		this.served.add(s);
		return () => this.served.delete(s);
	}

	/**
	 * Ends the served streams whose caller the pool no longer admits (denied,
	 * forgotten, removed) or that lost the user role they were opened with:
	 * membership is checked when a stream opens, and a stream can live for hours.
	 */
	private recheckServed() {
		const owner = this.owner;
		for (const s of [...this.served]) {
			const peer = this.state.peers.get(s.machineId);
			const ok =
				peer &&
				owner &&
				this.admitsPeer(peer, s.who) &&
				s.team === this.teamPeer(peer.node) &&
				(!s.asOwner || isOwner(s.who, owner, this.ownerId));
			if (ok) continue;
			this.served.delete(s);
			s.end();
		}
	}

	/**
	 * The agent feed. A caller that can't act as the user (an allowed tagged
	 * node) gets it without approvals: prompts carry exact tool input, which
	 * is the user's alone, like transcripts.
	 */
	private streamResponse(
		since: string | null,
		machineId: string,
		userCapable: boolean,
		who: Identity,
	): Response {
		const release = this.holdStream(
			`stream:${machineId}`,
			MAX_STREAMS_PER_PEER,
		);
		const feed = this.peerFeed(this.state.peers.get(machineId)!);
		feed.tick();
		const strip = (agents: FedAgent[]) =>
			userCapable
				? agents
				: agents.map(({ approvals: _, childStatuses: _children, ...a }) => a);
		const body = sseStream((sendRaw, end) => {
			const untrack = this.serve(who, machineId, userCapable, end);
			const send = (event: string, data: Record<string, unknown>) =>
				sendRaw(event, {
					...data,
					...(Array.isArray(data.agents)
						? { agents: strip(data.agents as FedAgent[]) }
						: {}),
					...(Array.isArray(data.upserts)
						? { upserts: strip(data.upserts as FedAgent[]) }
						: {}),
				});
			const [bootId = "", seqText = ""] = (since ?? "").split(":");
			const replay =
				since && feed !== this.teamFeed
					? feed.since(bootId, Number(seqText))
					: null;
			if (replay)
				for (const d of replay)
					send("delta", { type: "delta", bootId: feed.bootId, ...d });
			else send("snapshot", { type: "snapshot", ...feed.snapshot() });
			const off = feed.listen((d) =>
				send("delta", { type: "delta", bootId: feed.bootId, ...d }),
			);
			return () => {
				off();
				untrack();
				release();
			};
		});
		return sseResponse(body);
	}

	/** One local agent's live transcript, for the user a peer forwards. */
	private async transcriptStream(
		q: URLSearchParams,
		machineId: string,
		who: Identity,
	): Promise<Response> {
		const user = this.forwardedUser({
			login: q.get("login"),
			node: q.get("node"),
		});
		const agent = q.get("agent") ?? "";
		authorize(user, "transcript.read", agent);
		if (!this.knows(agent)) {
			if (!agent || agent.includes("/") || agent.length > 512)
				throw new RpcError("not_found", "No such conversation");
			await this.service.app.agent(user, agent);
		}
		const release = this.holdStream(
			`transcript:${machineId}`,
			MAX_TRANSCRIPTS_PER_PEER,
		);
		const body = sseStream((send, end) => {
			const untrack = this.serve(who, machineId, true, end);
			const off = this.service.transcripts.subscribe(agent, (events) =>
				send("transcript", { events }),
			);
			const offNotice = this.service.events.on("sessionNotice", (notice) => {
				if (notice.agentId === agent)
					send("sessionNotice", {
						title: notice.title,
						description: notice.description,
						severity: notice.severity,
					});
			});
			return () => {
				offNotice();
				off();
				untrack();
				release();
			};
		});
		return sseResponse(body);
	}

	/** One local agent's worktree summary while watched, for the user a peer forwards. */
	private async changesStream(
		q: URLSearchParams,
		machineId: string,
		who: Identity,
	): Promise<Response> {
		const user = this.forwardedUser({
			login: q.get("login"),
			node: q.get("node"),
		});
		const agent = q.get("agent") ?? "";
		const mode = q.get("mode") === "base" ? "base" : "worktree";
		authorize(user, "transcript.read", agent);
		if (
			!(isLocalSubagentId(agent)
				? await this.service.subagents.row(agent)
				: !agent.includes("/") && this.service.registry.get(agent))
		)
			throw new RpcError("not_found", `no agent ${agent}`);
		// Shares the transcript streams' cap: both follow one agent for a viewer.
		const release = this.holdStream(
			`transcript:${machineId}`,
			MAX_TRANSCRIPTS_PER_PEER,
		);
		const body = sseStream((send, end) => {
			const untrack = this.serve(who, machineId, true, end);
			const off = this.service.changes.watch(agent, mode, (summary) =>
				send("changes", summary),
			);
			return () => {
				off();
				untrack();
				release();
			};
		});
		return sseResponse(body);
	}

	/**
	 * The originator of a forwarded action, as a principal here: the user
	 * (re-checked: the pool owner), the person at the forwarding node's
	 * terminal (operator), or an agent there (an agent principal no local
	 * agent shares: it may ask, never read another agent's transcript, stop
	 * others, or approve).
	 */
	private origin(
		peer: Principal,
		as: Partial<FedOrigin> | undefined,
	): Principal {
		const machineId = peer.kind === "peer" ? peer.machineId : "unknown";
		if (as?.kind === "agent")
			return { kind: "agent", agentId: `${machineId}/agent` };
		if (as?.kind === "operator") return { kind: "terminal" };
		return this.forwardedUser({ login: as?.login, node: as?.node });
	}

	/**
	 * The user a peer forwards, checked here (the pool owner's login). Never
	 * verified: no frame confers user authority. What needs it (approve,
	 * Stop) carries a WebAuthn assertion this node verifies itself.
	 */
	private forwardedUser(as: { login: unknown; node: unknown }): Principal {
		if (typeof as.login !== "string" || typeof as.node !== "string")
			throw new RpcError("bad_request", "a forwarded action names its user");
		if (!this.owner || as.login.toLowerCase() !== this.owner.toLowerCase())
			throw new RpcError("forbidden", `${as.login} is not this pool's owner`);
		return {
			kind: "human",
			login: as.login,
			node: clean(as.node, 100),
			verified: false,
		};
	}

	private async frame(
		peer: Peer,
		principal: Principal,
		raw: unknown,
		userCapable: boolean,
	): Promise<FrameResult> {
		const f = raw as UpFrame;
		try {
			switch (f?.type) {
				case "digest": {
					authorize(principal, "fed.digest");
					this.heard(peer);
					this.gossip(peer, f.digest);
					return {
						ok: true,
						digest: this.peerFeed(peer).digest(this.machineId),
					};
				}
				case "deliver":
					authorize(principal, "fed.deliver");
					this.heard(peer);
					return await this.receive(peer, f, userCapable);
				case "receipts": {
					authorize(principal, "fed.receipts");
					const message = this.service.store.getMessage(String(f.messageId));
					if (
						!message ||
						this.service.store.originOf(message.id) ||
						(this.teamPeer(peer.node) &&
							!this.service.store.receiptIdsWithPrefix(
								message.id,
								`${peer.machineId}/`,
							).size)
					)
						return fail(
							"not_found",
							`no message ${String(f.messageId)} sent here`,
						);
					applyReceipts(this.outboxCtx, peer, message.id, f.receipts);
					return { ok: true };
				}
				case "act":
					authorize(principal, "fed.act");
					// Only the owner's own nodes act for anyone; an allowed
					// tagged node shares its agents and messages, nothing more.
					if (!userCapable)
						return fail(
							"forbidden",
							"only your own nodes forward actions; this node is allowed as a peer",
						);
					if (
						!this.checkRate(
							`act:${peer.machineId}`,
							ACTS_PER_MINUTE,
							Date.now(),
						)
					)
						return fail(
							"rate_limited",
							`at most ${ACTS_PER_MINUTE} forwarded actions a minute`,
						);
					return await this.perform(principal, peer, f.as, f.action);
				default:
					return fail(
						"unsupported",
						`unknown frame ${String((f as { type?: unknown })?.type).slice(0, 40)}`,
					);
			}
		} catch (e) {
			const err =
				e instanceof RpcError
					? e
					: new RpcError("internal", (e as Error).message);
			return fail(err.code, err.message);
		}
	}

	private checkRate(key: string, cap: number, now: number) {
		// Bounded: windows that emptied are dropped once the map grows.
		if (this.rate.size > 10_000)
			for (const [k, v] of this.rate)
				if (!v.some((t) => now - t < INTERVALS.rateWindowMs))
					this.rate.delete(k);
		const log = (this.rate.get(key) ?? []).filter(
			(t) => now - t < INTERVALS.rateWindowMs,
		);
		if (log.length >= cap) {
			this.rate.set(key, log);
			return false;
		}
		log.push(now);
		this.rate.set(key, log);
		return true;
	}

	/**
	 * A message from a peer for some of this node's agents. Stored under the
	 * same id (a redelivery changes nothing and is not pushed again), checked
	 * against inbound policy and rate limits, then delivered locally.
	 */

	private async receive(
		peer: Peer,
		f: Extract<UpFrame, { type: "deliver" }>,
		userCapable: boolean,
	): Promise<FrameResult> {
		return receiveFrame(
			{
				service: this.service,
				iv: this.iv,
				machineId: this.machineId,
				checkRate: (key, cap, now) => this.checkRate(key, cap, now),
				forwardedUser: (as) => this.forwardedUser(as),
				peerHas: (machineId, feature) => this.peerHas(machineId, feature),
				readyReceipt: (p, r) => this.readyReceipt(p, r),
				returnAlias: (p, t, s) => this.returnAlias(p, t, s),
				sender: (id, fromName) => this.sender(id, fromName),
				subagentTarget: (id) => this.subagentTarget(id),
				teamOperator: (p) => this.teamOperator(p),
				teamPeer: (node) => this.teamPeer(node),
			},
			peer,
			f,
			userCapable,
		);
	}

	/** A user action a peer forwarded, re-authorized here as that user. */
	private async perform(
		peer: Principal,
		link: Peer,
		as: Partial<FedOrigin> | undefined,
		action: FedAction,
	): Promise<FrameResult> {
		const user = this.origin(peer, as);
		let res: FrameResult = fail("internal", "action did not complete");
		try {
			res = await dispatchPerform(
				{
					service: this.service,
					rpFor: (l) => this.rpFor(l),
					hasStopTarget: (id) => this.hasStopTarget(id),
				},
				user,
				link,
				action,
			);
			return res;
		} catch (e) {
			if (e instanceof RpcError) {
				res = fail(e.code, e.message);
				return res;
			}
			throw e;
		} finally {
			// Every forwarded action leaves an audit row with its actual outcome.
			this.service.store.audit({
				at: Date.now(),
				principal: `${principalLabel(peer)} for ${principalLabel(user)}`,
				op: `fed.${clean(String(action?.op ?? "?"), 40)}`,
				target:
					"agent" in (action ?? {})
						? clean(String((action as { agent: unknown }).agent), 300)
						: "id" in (action ?? {})
							? clean(String((action as { id: unknown }).id), 300)
							: null,
				detail: res.ok ? null : clean(String(res.code ?? "failed"), 120),
				ok: res.ok,
			});
		}
	}
}

/**
 * A home node's queue items as this node shows them: the agent by its pool
 * address, a local sender id under that machine, nothing malformed.
 */
function queueItemsFrom(
	raw: unknown,
	machineId: string,
	address: string,
): QueueItem[] {
	if (!Array.isArray(raw)) return [];
	const out: QueueItem[] = [];
	for (const i of raw as Partial<QueueItem>[]) {
		if (!i || typeof i.messageId !== "string" || typeof i.body !== "string")
			continue;
		const fromId = String(i.from?.id ?? "");
		out.push({
			messageId: i.messageId.slice(0, 100),
			agentId: address,
			from: {
				id: splitAddress(fromId) ? fromId : `${machineId}/${fromId}`,
				name: clean(String(i.from?.name ?? "unknown"), 100),
			},
			mine: i.mine === true,
			body: i.body,
			priority:
				i.priority === "urgent" || i.priority === "fyi" ? i.priority : "normal",
			createdAt: Number(i.createdAt) || 0,
			state: QUEUE_STATES.has(i.state as QueueState)
				? (i.state as QueueState)
				: "next-turn",
			detail: typeof i.detail === "string" ? i.detail.slice(0, 500) : null,
			attempt: Number(i.attempt) || 1,
			dueAt: typeof i.dueAt === "number" ? i.dueAt : null,
			where: "home",
			canWithdraw: i.canWithdraw === true,
			canPromote: i.canPromote === true,
			canEdit: i.canEdit === true,
			why: {
				...(typeof i.why?.withdraw === "string"
					? { withdraw: i.why.withdraw.slice(0, 300) }
					: {}),
				...(typeof i.why?.promote === "string"
					? { promote: i.why.promote.slice(0, 300) }
					: {}),
				...(typeof i.why?.edit === "string"
					? { edit: i.why.edit.slice(0, 300) }
					: {}),
			},
		});
	}
	return out;
}

const QUEUE_STATES: ReadonlySet<QueueState> = new Set([
	"steering",
	"idle",
	"next-turn",
	"held",
	"retrying",
	"offline",
	"sending",
]);
