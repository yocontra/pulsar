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

export interface PoolView extends ActingRelay {
	sharedSessionUrl?(address: string): string | null;
	readonly machineId: string;
	agents(): Agent[];
	observedSubagents?(): Agent[];
	observedSubagent?(address: string): Agent | undefined;
	hasFreshStatus?(machineId: string): boolean;
	get(address: string): Agent | undefined;
	needsYou(address: string): NeedsYou | null;
	wake(address: string): Wake | null;
	hasTranscript(address: string): boolean;
	subagentCounts?(address: string): SubagentCounts | null;
	statusSince(address: string): number | null;
	canStop(address: string): boolean;
	stopOptions(address: string, as: Principal): Promise<unknown>;
	stopAgent(
		address: string,
		as: Principal,
		assertion?: unknown,
	): Promise<unknown>;
	launchRead?(
		machineId: string,
		req: LaunchRead,
		as: Principal,
	): Promise<unknown>;
	inspect?(
		address: string,
		input: InspectInput,
		as: Principal,
	): Promise<RemoteAnswer>;
	inspectPart?(
		address: string,
		token: string,
		name: string,
		offset: number,
		as: Principal,
	): Promise<{ data: string; bytes: number }>;
	machines(): PoolMachine[];
	machine(machineId: string): PoolMachine | undefined;
	version(): number;
	enqueue(
		machineId: string,
		message: Message,
		sender: Agent,
		fromUser: boolean,
		targets: Agent[],
	): Pick<Receipt, "state" | "detail" | "via">;
	ask(
		q: AskRequest,
		as?: Principal,
	): Promise<{
		answers: { machineId: string; response: AskResponse }[];
		missing: string[];
	}>;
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
	readonly transcripts: RemoteTranscripts;
	subagents?(
		address: string,
		as?: Principal,
		lookup?: { key?: string; includeOlder?: boolean },
	): Promise<SubagentList>;
	readonly changes?: RemoteChanges;
	readonly attachments?: RemoteAttachments;
	readonly controls?: RemoteControls;
	gitRead?(
		address: string,
		what: "status" | "pr",
		as?: Principal,
	): Promise<unknown>;
	issueRead?(address: string, as?: Principal): Promise<unknown>;
	gitReview?(
		address: string,
		path: string | null,
		as?: Principal,
	): Promise<unknown>;
	readonly approvals: RemoteApprovals;
	readonly queue?: RemoteQueue;
	readonly usage?: PoolUsage;
	readonly hosted?: Pick<RemoteHosted, "observe" | "detail"> &
		Partial<Pick<RemoteHosted, "older">>;
	readonly diagnostics?: PoolDiagnostics;
	readonly terminals?: RemoteTerminals;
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
	linkSince?: number;
	reason?: string;
	agents: number;
}

export interface RemoteApprovals {
	approval(id: string): Approval | null;
	pendingFor(address: string): Approval[];
	options(
		as: Principal,
		id: string,
		decision: ApprovalDecision,
		note: string | null,
		answer: InteractionAnswer | null,
	): Promise<{ options: unknown } | { register: true }>;
	decide(
		as: Principal,
		id: string,
		decision: ApprovalDecision,
		note: string | null,
		assertion: unknown,
		answer: InteractionAnswer | null,
	): Promise<DecideResponse>;
}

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
	watch(
		address: string,
		mode: ChangesMode,
		fn: (s: ChangesSummary) => void,
	): () => void;
}

export function isAddress(id: string): boolean {
	return id.includes("/") && !isLocalSubagentId(id);
}

export const SUB_MARK = "/sub:";

export function splitSubagentId(
	id: string,
): { parentId: string; key: string } | null {
	const at = id.lastIndexOf(SUB_MARK);
	if (at <= 0) return null;
	const key = id.slice(at + SUB_MARK.length);
	if (!key || key.includes("/")) return null;
	return { parentId: id.slice(0, at), key };
}

export function isLocalSubagentId(id: string): boolean {
	const parts = splitSubagentId(id);
	return Boolean(
		parts && !parts.parentId.includes("/") && parts.parentId.includes(":"),
	);
}

export function isRemote(agent: Agent): boolean {
	return Boolean(agent.meta.machineId) && isAddress(agent.id);
}

export function splitAddress(
	id: string,
): { machineId: string; localId: string } | null {
	if (isLocalSubagentId(id)) return null;
	const slash = id.indexOf("/");
	if (slash <= 0) return null;
	return { machineId: id.slice(0, slash), localId: id.slice(slash + 1) };
}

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

export interface RemoteQueueAct {
	messageId: string;
	action: "withdraw" | "promote" | "edit";
	body?: string;
}

export interface RemoteQueue {
	list(address: string, as: Principal): Promise<QueueItem[]>;
	act(
		address: string,
		req: RemoteQueueAct,
		as: Principal,
	): Promise<Receipt | null>;
	wake(machineId: string): void;
}
