import type { PoolDiagnostics } from "../diagnostics/pool.ts";
import type {
	HostedMachine,
	HostedPage,
	HostedPageProvider,
	HostedProvider,
	HostedTaskDetail,
} from "../hosted/wire.ts";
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
	readonly hosted?: RemoteHostedPort;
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

export {
	isAddress,
	isLocalSubagentId,
	isRemote,
	SUB_MARK,
	splitAddress,
	splitSubagentId,
} from "../address.ts";

export interface RemoteHostedPort {
	observe(as: Principal, fresh?: boolean): Promise<HostedMachine[]>;
	detail(
		provider: HostedProvider,
		id: string,
		machineId: string,
		as: Principal,
	): Promise<HostedTaskDetail>;
	older?(
		q: { provider: HostedPageProvider; machine: string; cursor: string },
		as: Principal,
	): Promise<HostedPage>;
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

/**
 * Aggregates multiple `PoolView` contributions (e.g. `mesh` + `ssh`) behind a
 * single `PoolView`, routing calls by `machineId` ownership or `<provider>:`
 * prefix while preserving single-pool behavior seamlessly.
 */
export class CompositePool implements PoolView {
	private readonly entries = new Map<string, PoolView>();
	private readonly fallbackMachineId: string;
	private changeCounter = 0;

	constructor(
		initial?: ReadonlyArray<{ id: string; pool: PoolView }>,
		fallbackMachineId = "",
	) {
		this.fallbackMachineId = fallbackMachineId;
		if (initial) {
			for (const entry of initial) {
				this.entries.set(entry.id, entry.pool);
			}
		}
	}

	set(id: string, pool: PoolView | null): void {
		if (pool === null) {
			if (this.entries.delete(id)) this.changeCounter++;
			return;
		}
		if (this.entries.get(id) === pool) return;
		this.entries.set(id, pool);
		this.changeCounter++;
	}

	delete(id: string): boolean {
		const removed = this.entries.delete(id);
		if (removed) this.changeCounter++;
		return removed;
	}

	get size(): number {
		return this.entries.size;
	}

	list(): Array<{ id: string; pool: PoolView }> {
		return [...this.entries.entries()].map(([id, pool]) => ({ id, pool }));
	}

	private allPools(): PoolView[] {
		return [...this.entries.values()];
	}

	private singlePool(): PoolView | undefined {
		if (this.entries.size !== 1) return undefined;
		return this.entries.values().next().value;
	}

	private ownerOfMachine(machineId: string): PoolView | undefined {
		for (const pool of this.entries.values()) {
			if (pool.machine(machineId)) return pool;
		}
		for (const [id, pool] of this.entries) {
			if (machineId.startsWith(`${id}:`)) return pool;
		}
		return this.singlePool();
	}

	private ownerOfAddress(address: string): PoolView | undefined {
		for (const pool of this.entries.values()) {
			if (pool.get(address)) return pool;
		}
		const colonIdx = address.indexOf(":");
		if (colonIdx > 0) {
			const prefix = address.slice(0, colonIdx);
			const prefixed = this.entries.get(prefix);
			if (prefixed) return prefixed;
		}
		const slashIdx = address.indexOf("/");
		if (slashIdx > 0) {
			const mId = address.slice(0, slashIdx);
			const byMachine = this.ownerOfMachine(mId);
			if (byMachine) return byMachine;
		}
		for (const pool of this.entries.values()) {
			if (pool.observedSubagent?.(address)) return pool;
		}
		return this.singlePool();
	}

	private firstPool<T>(fn: (pool: PoolView) => T | undefined): T | undefined {
		for (const pool of this.entries.values()) {
			const v = fn(pool);
			if (v !== undefined) return v;
		}
		return undefined;
	}

	private firstPoolNull<T>(fn: (pool: PoolView) => T | null): T | null {
		for (const pool of this.entries.values()) {
			const v = fn(pool);
			if (v !== null) return v;
		}
		return null;
	}

	get machineId(): string {
		const first = this.entries.values().next().value;
		return first?.machineId ?? this.fallbackMachineId;
	}

	agents(): Agent[] {
		const seen = new Set<string>();
		const out: Agent[] = [];
		for (const pool of this.entries.values()) {
			for (const a of pool.agents()) {
				if (seen.has(a.id)) continue;
				seen.add(a.id);
				out.push(a);
			}
		}
		return out;
	}

	observedSubagents(): Agent[] {
		const seen = new Set<string>();
		const out: Agent[] = [];
		for (const pool of this.entries.values()) {
			for (const a of pool.observedSubagents?.() ?? []) {
				if (seen.has(a.id)) continue;
				seen.add(a.id);
				out.push(a);
			}
		}
		return out;
	}

	observedSubagent(address: string): Agent | undefined {
		return this.firstPool((p) => p.observedSubagent?.(address));
	}

	hasFreshStatus(machineId: string): boolean {
		const pool = this.ownerOfMachine(machineId);
		return pool?.hasFreshStatus?.(machineId) ?? false;
	}

	sharedSessionUrl(address: string): string | null {
		return this.ownerOfAddress(address)?.sharedSessionUrl?.(address) ?? null;
	}

	get(address: string): Agent | undefined {
		return this.firstPool((p) => p.get(address));
	}

	needsYou(address: string): NeedsYou | null {
		return this.ownerOfAddress(address)?.needsYou(address) ?? null;
	}

	wake(address: string): Wake | null {
		return this.ownerOfAddress(address)?.wake(address) ?? null;
	}

	hasTranscript(address: string): boolean {
		return this.ownerOfAddress(address)?.hasTranscript(address) ?? false;
	}

	subagentCounts(address: string): SubagentCounts | null {
		return this.ownerOfAddress(address)?.subagentCounts?.(address) ?? null;
	}

	statusSince(address: string): number | null {
		return this.ownerOfAddress(address)?.statusSince(address) ?? null;
	}

	canStop(address: string): boolean {
		return this.ownerOfAddress(address)?.canStop(address) ?? false;
	}

	async stopOptions(address: string, as: Principal): Promise<unknown> {
		const pool = this.ownerOfAddress(address);
		if (!pool) throw new Error(`no pool owns agent ${address}`);
		return pool.stopOptions(address, as);
	}

	async stopAgent(
		address: string,
		as: Principal,
		assertion?: unknown,
	): Promise<unknown> {
		const pool = this.ownerOfAddress(address);
		if (!pool) throw new Error(`no pool owns agent ${address}`);
		return pool.stopAgent(address, as, assertion);
	}

	async launchRead(
		machineId: string,
		req: LaunchRead,
		as: Principal,
	): Promise<unknown> {
		const pool = this.ownerOfMachine(machineId);
		if (!pool?.launchRead)
			throw new Error(`no pool supports launchRead for ${machineId}`);
		return pool.launchRead(machineId, req, as);
	}

	async inspect(
		address: string,
		input: InspectInput,
		as: Principal,
	): Promise<RemoteAnswer> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.inspect)
			throw new Error(`no pool supports inspect for ${address}`);
		return pool.inspect(address, input, as);
	}

	async inspectPart(
		address: string,
		token: string,
		name: string,
		offset: number,
		as: Principal,
	): Promise<{ data: string; bytes: number }> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.inspectPart)
			throw new Error(`no pool supports inspectPart for ${address}`);
		return pool.inspectPart(address, token, name, offset, as);
	}

	machines(): PoolMachine[] {
		const seen = new Set<string>();
		const out: PoolMachine[] = [];
		for (const pool of this.entries.values()) {
			for (const m of pool.machines()) {
				if (seen.has(m.machineId)) continue;
				seen.add(m.machineId);
				out.push(m);
			}
		}
		return out;
	}

	machine(machineId: string): PoolMachine | undefined {
		for (const pool of this.entries.values()) {
			const m = pool.machine(machineId);
			if (m) return m;
		}
		return undefined;
	}

	version(): number {
		let total = this.changeCounter;
		for (const pool of this.entries.values()) total += pool.version();
		return total;
	}

	enqueue(
		machineId: string,
		message: Message,
		sender: Agent,
		fromUser: boolean,
		targets: Agent[],
	): Pick<Receipt, "state" | "detail" | "via"> {
		const pool = this.ownerOfMachine(machineId);
		if (!pool) {
			return {
				state: "failed",
				detail: `no pool owns machine ${machineId}`,
				via: "pool",
			};
		}
		return pool.enqueue(machineId, message, sender, fromUser, targets);
	}

	async ask(
		q: AskRequest,
		as?: Principal,
	): Promise<{
		answers: { machineId: string; response: AskResponse }[];
		missing: string[];
	}> {
		const pools = this.allPools();
		if (pools.length === 0) return { answers: [], missing: [] };
		if (pools.length === 1) return pools[0]!.ask(q, as);
		const results = await Promise.all(pools.map((p) => p.ask(q, as)));
		return {
			answers: results.flatMap((r) => r.answers),
			missing: [...new Set(results.flatMap((r) => r.missing))],
		};
	}

	async searchMessages(
		q: string,
		limit: number,
		as?: Principal,
	): Promise<{
		answers: { machineId: string; hits: MessageHit[] }[];
		missing: string[];
	}> {
		const pools = this.allPools().filter((p) => p.searchMessages);
		if (pools.length === 0) return { answers: [], missing: [] };
		if (pools.length === 1) return pools[0]!.searchMessages!(q, limit, as);
		const results = await Promise.all(
			pools.map((p) => p.searchMessages!(q, limit, as)),
		);
		return {
			answers: results.flatMap((r) => r.answers),
			missing: [...new Set(results.flatMap((r) => r.missing))],
		};
	}

	async projectOverlaps(
		machineId: string,
		project: string,
		as: Principal,
		limit: number,
	): Promise<ProjectOverlaps | null> {
		const pool = this.ownerOfMachine(machineId);
		return (
			(await pool?.projectOverlaps?.(machineId, project, as, limit)) ?? null
		);
	}

	async searchSavedMessages(
		q: string,
		as: Principal,
		limit: number,
		previous: SavedSearchPeer[],
	): Promise<SavedSearchPeer[]> {
		const pools = this.allPools().filter((p) => p.searchSavedMessages);
		if (pools.length === 0) return [];
		if (pools.length === 1)
			return pools[0]!.searchSavedMessages!(q, as, limit, previous);
		const results = await Promise.all(
			pools.map((p) => p.searchSavedMessages!(q, as, limit, previous)),
		);
		return results.flat();
	}

	async searchSavedSessions(
		query: string,
		as: Principal,
	): Promise<SavedSessionHit[]> {
		const pools = this.allPools().filter((p) => p.searchSavedSessions);
		if (pools.length === 0) return [];
		if (pools.length === 1) return pools[0]!.searchSavedSessions!(query, as);
		const results = await Promise.all(
			pools.map((p) => p.searchSavedSessions!(query, as)),
		);
		return results.flat();
	}

	async savedAgent(address: string, as: Principal): Promise<AgentRow> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.savedAgent) throw new Error(`no saved agent ${address}`);
		return pool.savedAgent(address, as);
	}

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
		const pool = this.ownerOfAddress(address);
		if (!pool?.searchAgentMessages) return { hits: [] };
		return pool.searchAgentMessages(address, q, limit, as, cursor);
	}

	async subagents(
		address: string,
		as?: Principal,
		lookup?: { key?: string; includeOlder?: boolean },
	): Promise<SubagentList> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.subagents)
			throw new Error(`no pool supports subagents for ${address}`);
		return pool.subagents(address, as, lookup);
	}

	async gitRead(
		address: string,
		what: "status" | "pr",
		as?: Principal,
	): Promise<unknown> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.gitRead)
			throw new Error(`no pool supports gitRead for ${address}`);
		return pool.gitRead(address, what, as);
	}

	async issueRead(address: string, as?: Principal): Promise<unknown> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.issueRead)
			throw new Error(`no pool supports issueRead for ${address}`);
		return pool.issueRead(address, as);
	}

	async gitReview(
		address: string,
		path: string | null,
		as?: Principal,
	): Promise<unknown> {
		const pool = this.ownerOfAddress(address);
		if (!pool?.gitReview)
			throw new Error(`no pool supports gitReview for ${address}`);
		return pool.gitReview(address, path, as);
	}

	readonly transcripts: RemoteTranscripts = {
		page: (address, cursor, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.transcripts.page(address, cursor, as);
		},
		image: (address, imageId, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.transcripts.image(address, imageId, as);
		},
		subscribe: (address, fn) => {
			const pool = this.ownerOfAddress(address);
			if (!pool) return () => {};
			return pool.transcripts.subscribe(address, fn);
		},
	};

	readonly changes: RemoteChanges = {
		summary: (address, mode, as, cursor) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.changes)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.changes.summary(address, mode, as, cursor);
		},
		file: (address, mode, path, as, cursor) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.changes)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.changes.file(address, mode, path, as, cursor);
		},
		watch: (address, mode, fn) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.changes) return () => {};
			return pool.changes.watch(address, mode, fn);
		},
	};

	readonly attachments: RemoteAttachments = {
		forwardLines: (parent, child, refs, as, session) => {
			const pool = this.ownerOfAddress(parent) ?? this.ownerOfAddress(child);
			if (!pool?.attachments?.forwardLines)
				return Promise.reject(new Error("no pool supports attachment forward"));
			return pool.attachments.forwardLines(parent, child, refs, as, session);
		},
		progress: (address, file, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.attachments)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.attachments.progress(address, file, as);
		},
		chunk: (address, chunk, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.attachments)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.attachments.chunk(address, chunk, as);
		},
		files: (address, q, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.attachments)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.attachments.files(address, q, as);
		},
		tree: (address, path, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.attachments)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.attachments.tree(address, path, as);
		},
		read: (address, path, as, reveal) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.attachments)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.attachments.read(address, path, as, reveal);
		},
		image: (address, path, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.attachments)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.attachments.image(address, path, as);
		},
	};

	readonly controls: RemoteControls = {
		modes: (address, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.controls)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.controls.modes(address, as);
		},
		commands: (address, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.controls)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.controls.commands(address, as);
		},
	};

	readonly approvals: RemoteApprovals = {
		approval: (id) => this.firstPoolNull((p) => p.approvals.approval(id)),
		pendingFor: (address) =>
			this.ownerOfAddress(address)?.approvals.pendingFor(address) ?? [],
		options: (as, id, decision, note, answer) => {
			const pool =
				this.allPools().find((p) => p.approvals.approval(id) !== null) ??
				this.singlePool();
			if (!pool) return Promise.reject(new Error(`no approval ${id}`));
			return pool.approvals.options(as, id, decision, note, answer);
		},
		decide: (as, id, decision, note, assertion, answer) => {
			const pool =
				this.allPools().find((p) => p.approvals.approval(id) !== null) ??
				this.singlePool();
			if (!pool) return Promise.reject(new Error(`no approval ${id}`));
			return pool.approvals.decide(as, id, decision, note, assertion, answer);
		},
	};

	readonly queue: RemoteQueue = {
		list: (address, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.queue) return Promise.resolve([]);
			return pool.queue.list(address, as);
		},
		act: (address, req, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.queue) return Promise.resolve(null);
			return pool.queue.act(address, req, as);
		},
		wake: (machineId) => {
			this.ownerOfMachine(machineId)?.queue?.wake(machineId);
		},
	};

	readonly usage: PoolUsage = {
		usage: async (period, tzMinutes, as) => {
			const pools = this.allPools().filter((p) => p.usage);
			if (pools.length === 0) return [];
			if (pools.length === 1)
				return pools[0]!.usage!.usage(period, tzMinutes, as);
			const results = await Promise.all(
				pools.map((p) => p.usage!.usage(period, tzMinutes, as)),
			);
			return results.flat();
		},
		agentUsage: (address, as) => {
			const pool = this.ownerOfAddress(address);
			if (!pool?.usage)
				return Promise.reject(new Error(`no pool owns agent ${address}`));
			return pool.usage.agentUsage(address, as);
		},
	};

	readonly hosted: RemoteHostedPort = {
		observe: async (as, fresh) => {
			const pools = this.allPools().filter((p) => p.hosted);
			if (pools.length === 0) return [];
			if (pools.length === 1) return pools[0]!.hosted!.observe(as, fresh);
			const results = await Promise.all(
				pools.map((p) => p.hosted!.observe(as, fresh)),
			);
			return results.flat();
		},
		detail: (provider, id, machineId, as) => {
			const pool = this.ownerOfMachine(machineId);
			if (!pool?.hosted)
				return Promise.reject(new Error(`no pool owns machine ${machineId}`));
			return pool.hosted.detail(provider, id, machineId, as);
		},
		older: (q, as) => {
			const pool = this.ownerOfMachine(q.machine);
			if (!pool?.hosted?.older)
				return Promise.reject(new Error(`no pool owns machine ${q.machine}`));
			return pool.hosted.older(q, as);
		},
	};

	readonly diagnostics: PoolDiagnostics = {
		peers: () => {
			const out = [];
			for (const pool of this.entries.values()) {
				if (pool.diagnostics) out.push(...pool.diagnostics.peers());
			}
			return out;
		},
		one: async (machineId, fresh, as) => {
			const pool = this.ownerOfMachine(machineId);
			return (await pool?.diagnostics?.one(machineId, fresh, as)) ?? null;
		},
	};

	readonly terminals: RemoteTerminals = {
		list: async (ownerLogin) => {
			const pools = this.allPools().filter((p) => p.terminals);
			if (pools.length === 0) return [];
			if (pools.length === 1) return pools[0]!.terminals!.list(ownerLogin);
			const results = await Promise.all(
				pools.map((p) => p.terminals!.list(ownerLogin)),
			);
			return results.flat();
		},
		poll: (machineId, localTermId, cursor, ownerLogin) => {
			const pool = this.ownerOfMachine(machineId);
			if (!pool?.terminals)
				return Promise.reject(new Error(`no pool owns machine ${machineId}`));
			return pool.terminals.poll(machineId, localTermId, cursor, ownerLogin);
		},
		write: (machineId, localTermId, data, ownerLogin) => {
			const pool = this.ownerOfMachine(machineId);
			if (!pool?.terminals)
				return Promise.reject(new Error(`no pool owns machine ${machineId}`));
			return pool.terminals.write(machineId, localTermId, data, ownerLogin);
		},
		resize: (machineId, localTermId, cols, rows, ownerLogin) => {
			const pool = this.ownerOfMachine(machineId);
			if (!pool?.terminals)
				return Promise.reject(new Error(`no pool owns machine ${machineId}`));
			return pool.terminals.resize(
				machineId,
				localTermId,
				cols,
				rows,
				ownerLogin,
			);
		},
		close: (machineId, localTermId, ownerLogin) => {
			const pool = this.ownerOfMachine(machineId);
			if (!pool?.terminals)
				return Promise.reject(new Error(`no pool owns machine ${machineId}`));
			return pool.terminals.close(machineId, localTermId, ownerLogin);
		},
	};

	sender(id: string, fromName: string): Agent | null {
		return this.ownerOfAddress(id)?.sender(id, fromName) ?? null;
	}

	async actingOptions(
		machineId: string,
		act: import("./acting.ts").RelayedAct,
		as: Principal,
	): Promise<unknown> {
		const pool = this.ownerOfMachine(machineId);
		if (!pool) throw new Error(`no pool owns machine ${machineId}`);
		return pool.actingOptions(machineId, act, as);
	}

	async acting(
		machineId: string,
		act: import("./acting.ts").RelayedAct & { assertion: unknown },
		as: Principal,
	): Promise<unknown> {
		const pool = this.ownerOfMachine(machineId);
		if (!pool) throw new Error(`no pool owns machine ${machineId}`);
		return pool.acting(machineId, act, as);
	}

	machineIdOf(machine: string): string | null {
		return this.firstPoolNull((p) => p.machineIdOf(machine));
	}
}
