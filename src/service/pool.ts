import type { PoolDiagnostics } from "../federation/diagnostics.ts";
import type { RemoteHosted } from "../federation/hosted.ts";
import type {
	AgentRow,
	Approval,
	ApprovalDecision,
	AskRequest,
	AskResponse,
	AttachmentProgress,
	ChangesMode,
	ChangesSummary,
	DecideResponse,
	FileContent,
	FileDiff,
	FileSearch,
	FileTree,
	InteractionAnswer,
	Link,
	MessageHit,
	NeedsYou,
	ProjectOverlaps,
	QueueItem,
	SavedSearchCoverage,
	SavedSessionHit,
	SubagentCounts,
	SubagentList,
	TerminalSessionInfo,
	Wake,
} from "../http/wire.ts";
import type { TranscriptListener } from "../transcripts/tailer.ts";
import type { MediaType } from "../transcripts/types.ts";
import type { Agent, Message, Receipt } from "../types.ts";
import type { PoolUsage } from "../usage/index.ts";
import type { ActingRelay } from "./acting.ts";
import type { Principal } from "./caller.ts";
import type { RemoteControls } from "./controls.ts";
import type { InspectInput, RemoteAnswer } from "./inspector.ts";
import type { LaunchRead } from "./launch.ts";
import type { TranscriptPageResult } from "./transcripts.ts";

export interface SavedSearchPeer extends SavedSearchCoverage {
	cursor?: string;
	hits?: MessageHit[];
	agents?: AgentRow[];
}

/**
 * The rest of the pool as this node's service sees it. Federation
 * (`src/federation/`) implements it; without it every view is local only.
 *
 * Remote agents are `Agent` records whose `id` is the pool address
 * `<machineId>/<localId>` and whose `meta` holds `machineId` and `localId`.
 * Local agent ids never contain `/`, so an id with one is never a local
 * agent. A local subagent id (`<agent id>/sub:<key>`) has one, but its
 * first part is a local agent id (`harness:…`, never a bare machine id).
 */
export interface PoolView extends ActingRelay {
	sharedSessionUrl?(address: string): string | null;
	/** This node's machine id. */
	readonly machineId: string;
	/** Remote agents, including those on machines that can't be reached now. */
	agents(): Agent[];
	observedSubagents?(): Agent[];
	observedSubagent?(address: string): Agent | undefined;
	hasFreshStatus?(machineId: string): boolean;
	get(address: string): Agent | undefined;
	needsYou(address: string): NeedsYou | null;
	/** What a normal message would do, as the home node last said. */
	wake(address: string): Wake | null;
	hasTranscript(address: string): boolean;
	/** Its subagent counts, as the home node last said (absent from older nodes). */
	subagentCounts?(address: string): SubagentCounts | null;
	/** When its status last changed, as the home node said; null from older nodes. */
	statusSince(address: string): number | null;
	/** The home node can interrupt it, and it is reachable now. */
	canStop(address: string): boolean;
	/** Relayed Stop: request options from the agent's home node (a challenge for this Stop). */
	stopOptions(address: string, as: Principal): Promise<unknown>;
	/** Relayed Stop: the browser's assertion, which the home node verifies before it stops. */
	stopAgent(
		address: string,
		as: Principal,
		assertion?: unknown,
	): Promise<unknown>;
	/**
	 * A launch read on another machine's home node (`launch.*`: a launch's
	 * state, the folders and harnesses it offers, a repo's branches).
	 */
	launchRead?(
		machineId: string,
		req: LaunchRead,
		as: Principal,
	): Promise<unknown>;
	/** `agents.inspect` read on the agent's home node (src/service/inspector.ts). */
	inspect?(
		address: string,
		input: InspectInput,
		as: Principal,
	): Promise<RemoteAnswer>;
	/** One part frame of the files a home node built for `inspect`. */
	inspectPart?(
		address: string,
		token: string,
		name: string,
		offset: number,
		as: Principal,
	): Promise<{ data: string; bytes: number }>;
	/** Every remote machine this node knows, with how it is reached. */
	machines(): PoolMachine[];
	machine(machineId: string): PoolMachine | undefined;
	/** Bumps whenever anything above changes (live views recompute then). */
	version(): number;
	/**
	 * Hands one message for agents on one peer to the outbox. Returns each
	 * target's first receipt state and detail ("waiting, studio is offline").
	 */
	enqueue(
		machineId: string,
		message: Message,
		sender: Agent,
		fromUser: boolean,
		targets: Agent[],
	): Pick<Receipt, "state" | "detail" | "via">;
	/**
	 * Asks every reachable peer about its own agents (`act: ask`), as `as`.
	 * Machines that do not answer in time are left out (`missing`).
	 */
	ask(
		q: AskRequest,
		as?: Principal,
	): Promise<{
		answers: { machineId: string; response: AskResponse }[];
		missing: string[];
	}>;
	/**
	 * Message search on every reachable peer (`act: search.messages`), as
	 * `as`; hits name each peer's own agent ids. Absent before message search.
	 */
	searchMessages?(
		q: string,
		limit: number,
		as?: Principal,
	): Promise<{
		answers: { machineId: string; hits: MessageHit[] }[];
		missing: string[];
	}>;
	projectOverlaps?(
		machineId: string,
		project: string,
		as: Principal,
		limit: number,
	): Promise<ProjectOverlaps | null>;
	searchSavedMessages?(
		q: string,
		as: Principal,
		limit: number,
		previous: SavedSearchPeer[],
	): Promise<SavedSearchPeer[]>;
	searchSavedSessions?(
		query: string,
		as: Principal,
	): Promise<SavedSessionHit[]>;
	savedAgent?(address: string, as: Principal): Promise<AgentRow>;
	/** Message search in one remote agent's transcript, on its home node (ids are pool addresses). */
	searchAgentMessages?(
		address: string,
		q: string,
		limit: number,
		as?: Principal,
		cursor?: string,
	): Promise<{
		hits: MessageHit[];
		nextCursor?: string;
		legacyRange?: true;
	}>;
	/** Transcripts of remote agents, read through their home node. */
	readonly transcripts: RemoteTranscripts;
	/**
	 * A remote agent's subagents, from its home node (ids are pool
	 * addresses). Absent before subagents existed; older peers answer
	 * not_found.
	 */
	subagents?(
		address: string,
		as?: Principal,
		lookup?: { key?: string; includeOlder?: boolean },
	): Promise<SubagentList>;
	/** Worktree changes of remote agents, read through their home node. */
	readonly changes?: RemoteChanges;
	/** Attachment bytes and the `@` file list of remote agents, through their home node. */
	readonly attachments?: RemoteAttachments;
	/** Modes and the `/` menu of remote agents, read on their home node. */
	readonly controls?: RemoteControls;
	/** A remote agent's git status or PR, read on its home node (src/service/git.ts). */
	gitRead?(
		address: string,
		what: "status" | "pr",
		as?: Principal,
	): Promise<unknown>;
	/**
	 * A remote agent's issue card, read on its home node (src/service/issues.ts).
	 * Older peers answer unsupported.
	 */
	issueRead?(address: string, as?: Principal): Promise<unknown>;
	/**
	 * A remote agent's PR review (`path` null), or one file's patch, read on
	 * its home node (src/service/pr-review.ts). Older peers answer unsupported.
	 */
	gitReview?(
		address: string,
		path: string | null,
		as?: Principal,
	): Promise<unknown>;
	/** Permission prompts of remote agents, decided by their home node. */
	readonly approvals: RemoteApprovals;
	/** Queues of remote agents, through their home node (absent before queues existed). */
	readonly queue?: RemoteQueue;
	/** Token usage of other machines and their agents (absent before usage existed). */
	readonly usage?: PoolUsage;
	readonly hosted?: Pick<RemoteHosted, "observe" | "detail"> &
		Partial<Pick<RemoteHosted, "older">>;
	/** Other machines' doctor reports (absent before Diagnostics existed). */
	readonly diagnostics?: PoolDiagnostics;
	/** Federated PTY terminals running on peer machines. */
	readonly terminals?: RemoteTerminals;
	/**
	 * The sender of a message that came from a peer (`<machineId>/<id>`), or
	 * null when the id is not such an address.
	 */
	sender(id: string, fromName: string): Agent | null;
}

export interface RemoteTerminalPoll {
	terminal: TerminalSessionInfo;
	chunk: string;
	cursor: number;
	alive: boolean;
	exitCode: number | null;
}

export interface RemoteTerminals {
	list(ownerLogin: string): Promise<TerminalSessionInfo[]>;
	poll(
		machineId: string,
		localTermId: string,
		cursor: number,
		ownerLogin: string,
	): Promise<RemoteTerminalPoll>;
	write(
		machineId: string,
		localTermId: string,
		data: string,
		ownerLogin: string,
	): Promise<void>;
	resize(
		machineId: string,
		localTermId: string,
		cols: number,
		rows: number,
		ownerLogin: string,
	): Promise<void>;
	close(
		machineId: string,
		localTermId: string,
		ownerLogin: string,
	): Promise<void>;
}

export interface PoolMachine {
	machineId: string;
	name: string;
	link: Link;
	/** When `link` last changed (ms). */
	linkSince?: number;
	/** Why it can't be reached: "asleep 14m", "upgrade pulsar on studio". */
	reason?: string;
	agents: number;
}

/**
 * Prompts of agents on other machines, as their home nodes share them.
 * Ids and agent ids are pool addresses.
 */
export interface RemoteApprovals {
	approval(id: string): Approval | null;
	pendingFor(address: string): Approval[];
	/**
	 * The relayed ceremony: the prompt's home node issues request options
	 * (its own credentials, a challenge bound to the prompt and answer, for
	 * this node's exact origin)...
	 */
	options(
		as: Principal,
		id: string,
		decision: ApprovalDecision,
		note: string | null,
		answer: InteractionAnswer | null,
	): Promise<{ options: unknown } | { register: true }>;
	/** ...and verifies the browser's assertion itself, then decides (first answer wins). */
	decide(
		as: Principal,
		id: string,
		decision: ApprovalDecision,
		note: string | null,
		assertion: unknown,
		answer: InteractionAnswer | null,
	): Promise<DecideResponse>;
}

/** Transcript reads forwarded to the agent's home node, as the original user. */
export interface RemoteTranscripts {
	page(
		address: string,
		cursor: string | null,
		as?: Principal,
	): Promise<TranscriptPageResult>;
	image(
		address: string,
		imageId: string,
		as?: Principal,
	): Promise<{ mediaType: MediaType; data: Buffer }>;
	subscribe(address: string, fn: TranscriptListener): () => void;
}

/** Worktree changes read through the agent's home node, as the original user. */
export interface RemoteChanges {
	summary(
		address: string,
		mode: ChangesMode,
		as?: Principal,
		cursor?: string,
	): Promise<ChangesSummary>;
	file(
		address: string,
		mode: ChangesMode,
		path: string,
		as?: Principal,
		cursor?: string,
	): Promise<FileDiff>;
	/** Live summaries while watched; returns the unsubscribe function. */
	watch(
		address: string,
		mode: ChangesMode,
		fn: (s: ChangesSummary) => void,
	): () => void;
}

/** True for a pool address (a remote agent's id). */
export function isAddress(id: string): boolean {
	return id.includes("/") && !isLocalSubagentId(id);
}

/** Marks a subagent id: `<parent id>/sub:<key>`. */
export const SUB_MARK = "/sub:";

/** `<parent>/sub:<key>` → its parts (the parent may be a pool address); null otherwise. */
export function splitSubagentId(
	id: string,
): { parentId: string; key: string } | null {
	const at = id.lastIndexOf(SUB_MARK);
	if (at <= 0) return null;
	const key = id.slice(at + SUB_MARK.length);
	if (!key || key.includes("/")) return null;
	return { parentId: id.slice(0, at), key };
}

/**
 * A local subagent id: its parent part has no `/` and names a harness
 * (`claude:…`). Machine ids are UUIDs, so a pool address's first part never
 * has a `:`.
 */
export function isLocalSubagentId(id: string): boolean {
	const parts = splitSubagentId(id);
	return Boolean(
		parts && !parts.parentId.includes("/") && parts.parentId.includes(":"),
	);
}

/** True for a remote agent record (see `PoolView`). */
export function isRemote(agent: Agent): boolean {
	return Boolean(agent.meta.machineId) && isAddress(agent.id);
}

/** `<machineId>/<localId>` → its parts; null for a local id. */
export function splitAddress(
	id: string,
): { machineId: string; localId: string } | null {
	if (isLocalSubagentId(id)) return null;
	const slash = id.indexOf("/");
	if (slash <= 0) return null;
	return { machineId: id.slice(0, slash), localId: id.slice(slash + 1) };
}

/**
 * Attachments and the `@` file list of agents on other machines (forwarded
 * actions to the home node, carrying the user). A chunk carries no
 * authority: it writes into an upload the home node opened after its own
 * passkey check, and must match the hashes that check signed.
 */
export interface RemoteAttachments {
	forwardLines?(
		parent: string,
		child: string,
		refs: string[],
		as: Principal,
		session?: string,
	): Promise<string[]>;
	progress(
		address: string,
		file: { upload: string; index: number },
		as: Principal,
	): Promise<AttachmentProgress>;
	chunk(
		address: string,
		chunk: {
			upload: string;
			index: number;
			offset: number;
			data: Uint8Array;
			resume?: boolean;
		},
		as: Principal,
	): Promise<AttachmentProgress>;
	files(address: string, q: string, as?: Principal): Promise<FileSearch>;
	/** The file viewer's reads (src/service/files.ts), by the home node. */
	tree(address: string, path: string, as?: Principal): Promise<FileTree>;
	read(
		address: string,
		path: string,
		as?: Principal,
		reveal?: boolean,
	): Promise<FileContent>;
	image(
		address: string,
		path: string,
		as?: Principal,
	): Promise<{ mediaType: string; data: Buffer }>;
}

/** A queue action on a remote agent's home node (the operator's own message). */
export interface RemoteQueueAct {
	messageId: string;
	action: "withdraw" | "promote" | "edit";
	body?: string;
}

/** Remote agents' queues (src/service/queue.ts); addresses are pool addresses. */
export interface RemoteQueue {
	/** What waits on the home node for the agent, as `as` sees it. */
	list(address: string, as: Principal): Promise<QueueItem[]>;
	/** Withdraw, send now or edit one of the operator's own messages there. */
	act(
		address: string,
		req: RemoteQueueAct,
		as: Principal,
	): Promise<Receipt | null>;
	/** Sends what waits in this node's outbox for that machine now. */
	wake(machineId: string): void;
}
