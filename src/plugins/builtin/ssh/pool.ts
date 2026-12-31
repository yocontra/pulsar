import type {
	AskRequest,
	AskResponse,
	AttachmentProgress,
	ChangesMode,
	ChangesSummary,
	FileContent,
	FileDiff,
	FileSearch,
	FileTree,
	Link,
} from "../../../http/wire.ts";
import type { Principal } from "../../../service/caller.ts";
import type {
	PoolMachine,
	PoolView,
	RemoteApprovals,
	RemoteAttachments,
	RemoteChanges,
	RemoteTranscripts,
} from "../../../service/pool.ts";
import type { Agent, Message, Receipt } from "../../../types.ts";
import {
	formatSshTarget,
	probeSshHost,
	type SshHostConfig,
	type SshHostProbeResult,
	type SshRunner,
} from "./control-master.ts";
import {
	gitDiff,
	gitStatus,
	listRemoteFiles,
	listRemoteSessions,
	type RemoteSessionInfo,
	readRemoteFile,
	searchRemoteFiles,
} from "./remote-ops.ts";

export interface SshHostState {
	readonly host: SshHostConfig;
	status: "unknown" | "online" | "offline";
	lastError?: string;
	lastCheckedAt?: number;
	latencyMs?: number;
	hostKeyFingerprint?: string;
	hostKeyType?: string;
	remoteUname?: string;
	sessions: RemoteSessionInfo[];
}

export interface SshPoolProviderOptions {
	readonly runner: SshRunner;
	readonly controlDir?: () => Promise<string | undefined> | string | undefined;
	readonly now?: () => number;
}

const SSH_PREFIX = "ssh:";

export function sshMachineId(hostId: string): string {
	return `${SSH_PREFIX}${hostId}`;
}

export function sshAgentId(hostId: string, sessionName: string): string {
	return `${SSH_PREFIX}${hostId}/${sessionName}`;
}

export function parseSshAddress(
	address: string,
): { hostId: string; sessionName: string | null } | null {
	if (!address.startsWith(SSH_PREFIX)) return null;
	const rest = address.slice(SSH_PREFIX.length);
	if (!rest) return null;
	const slash = rest.indexOf("/");
	if (slash < 0) return { hostId: rest, sessionName: null };
	const hostId = rest.slice(0, slash);
	const sessionName = rest.slice(slash + 1);
	if (!hostId) return null;
	return { hostId, sessionName: sessionName || null };
}

/**
 * PoolView implementation that exposes configured SSH hosts as `ssh:<hostId>`
 * machines and their remote tmux sessions as agents inside `CompositePool`.
 */
/** False when an edit makes earlier results for the host invalid. */
export function sameHost(a: SshHostConfig, b: SshHostConfig): boolean {
	return (
		a.host === b.host &&
		a.user === b.user &&
		a.port === b.port &&
		a.identityFile === b.identityFile &&
		a.defaultCwd === b.defaultCwd &&
		a.label === b.label
	);
}

export class SshPoolProvider implements PoolView {
	private readonly runner: SshRunner;
	private readonly getControlDir: SshPoolProviderOptions["controlDir"];
	private readonly now: () => number;
	private readonly states = new Map<string, SshHostState>();
	private rev = 0;

	constructor(hosts: readonly SshHostConfig[], opts: SshPoolProviderOptions) {
		this.runner = opts.runner;
		this.getControlDir = opts.controlDir;
		this.now = opts.now ?? Date.now;
		this.setHosts(hosts);
	}

	get machineId(): string {
		if (this.states.size === 1) {
			const first = this.states.keys().next().value;
			if (first) return sshMachineId(first);
		}
		return "ssh";
	}

	setHosts(hosts: readonly SshHostConfig[]): void {
		const nextIds = new Set(hosts.map((h) => h.id));
		let changed = false;
		for (const id of [...this.states.keys()]) {
			if (!nextIds.has(id)) {
				this.states.delete(id);
				changed = true;
			}
		}
		for (const host of hosts) {
			const existing = this.states.get(host.id);
			if (!existing) {
				this.states.set(host.id, {
					host,
					status: "unknown",
					sessions: [],
				});
				changed = true;
			} else if (!sameHost(existing.host, host)) {
				this.states.set(host.id, {
					host,
					status: "unknown",
					sessions: [],
				});
				changed = true;
			}
		}
		if (changed) this.rev++;
	}

	getHostState(hostId: string): SshHostState | undefined {
		return this.states.get(hostId);
	}

	listHostStates(): SshHostState[] {
		return [...this.states.values()];
	}

	/** `probed` is the host as it was when the probe started. */
	applyProbeResult(
		hostId: string,
		result: SshHostProbeResult,
		probed?: SshHostConfig,
	): void {
		const st = this.states.get(hostId);
		if (!st || (probed && !sameHost(st.host, probed))) return;
		st.status = result.reachable ? "online" : "offline";
		st.lastCheckedAt = this.now();
		st.latencyMs = result.latencyMs;
		st.lastError = result.error;
		if (result.hostKeyFingerprint) {
			st.hostKeyFingerprint = result.hostKeyFingerprint;
		}
		if (result.hostKeyType) {
			st.hostKeyType = result.hostKeyType;
		}
		if (result.remoteUname) {
			st.remoteUname = result.remoteUname;
		}
		this.rev++;
	}

	async refreshHost(hostId: string): Promise<SshHostProbeResult | null> {
		const st = this.states.get(hostId);
		if (!st) return null;
		const controlDir = await this.getControlDir?.();
		const probe = await probeSshHost(this.runner, st.host, { controlDir });
		this.applyProbeResult(hostId, probe, st.host);
		if (probe.reachable) {
			st.sessions = await listRemoteSessions(this.runner, st.host, {
				controlDir,
			});
			this.rev++;
		}
		return probe;
	}

	async refreshAll(): Promise<SshHostProbeResult[]> {
		const out: SshHostProbeResult[] = [];
		for (const id of this.states.keys()) {
			const res = await this.refreshHost(id);
			if (res) out.push(res);
		}
		return out;
	}

	private resolveHostAndCwd(address: string): {
		state: SshHostState;
		cwd: string;
	} | null {
		const parsed = parseSshAddress(address);
		if (!parsed) return null;
		const state = this.states.get(parsed.hostId);
		if (!state) return null;
		const session = parsed.sessionName
			? state.sessions.find((s) => s.name === parsed.sessionName)
			: undefined;
		const cwd = session?.cwd ?? state.host.defaultCwd ?? ".";
		return { state, cwd };
	}

	private toAgent(state: SshHostState, session: RemoteSessionInfo): Agent {
		const mId = sshMachineId(state.host.id);
		const name = `${state.host.label ?? state.host.id}:${session.name}`;
		return {
			id: sshAgentId(state.host.id, session.name),
			name,
			harness: "ssh-tmux",
			sessionId: session.name,
			pid: null,
			cwd: session.cwd ?? state.host.defaultCwd ?? null,
			project: null,
			branch: null,
			machine: state.host.label ?? state.host.id,
			tags: ["ssh", state.host.id],
			status: state.status === "online" ? "idle" : "unknown",
			model: null,
			activity: session.attached ? "attached" : "detached",
			inbound: "refuse",
			registered: true,
			reach: "pull",
			lastSeen: state.lastCheckedAt ?? state.host.addedAt,
			createdAt: session.createdAt || state.host.addedAt,
			meta: {
				sshHostId: state.host.id,
				sshTarget: formatSshTarget(state.host),
				machineId: mId,
			},
		};
	}

	agents(): Agent[] {
		const out: Agent[] = [];
		for (const state of this.states.values()) {
			for (const session of state.sessions) {
				out.push(this.toAgent(state, session));
			}
		}
		return out;
	}

	get(address: string): Agent | undefined {
		const parsed = parseSshAddress(address);
		if (!parsed?.sessionName) return undefined;
		const state = this.states.get(parsed.hostId);
		if (!state) return undefined;
		const session = state.sessions.find((s) => s.name === parsed.sessionName);
		return session ? this.toAgent(state, session) : undefined;
	}

	needsYou(): null {
		return null;
	}

	wake(): null {
		return null;
	}

	hasTranscript(): boolean {
		return false;
	}

	statusSince(address: string): number | null {
		const parsed = parseSshAddress(address);
		if (!parsed) return null;
		return this.states.get(parsed.hostId)?.lastCheckedAt ?? null;
	}

	canStop(): boolean {
		return false;
	}

	async stopOptions(): Promise<unknown> {
		return { supported: false, reason: "SSH session stop is not supported" };
	}

	async stopAgent(): Promise<unknown> {
		return { ok: false, reason: "SSH session stop is not supported" };
	}

	private toPoolMachine(state: SshHostState): PoolMachine {
		let link: Link = "asleep";
		if (state.status === "online") link = "tailnet";
		else if (state.status === "offline") link = "daemon-down";
		return {
			machineId: sshMachineId(state.host.id),
			name: state.host.label ?? state.host.id,
			link,
			...(state.lastCheckedAt !== undefined
				? { linkSince: state.lastCheckedAt }
				: {}),
			...(state.lastError ? { reason: state.lastError } : {}),
			agents: state.sessions.length,
		};
	}

	machines(): PoolMachine[] {
		return [...this.states.values()].map((s) => this.toPoolMachine(s));
	}

	machine(machineId: string): PoolMachine | undefined {
		if (!machineId.startsWith(SSH_PREFIX)) return undefined;
		const hostId = machineId.slice(SSH_PREFIX.length);
		const state = this.states.get(hostId);
		return state ? this.toPoolMachine(state) : undefined;
	}

	version(): number {
		return this.rev;
	}

	enqueue(
		_machineId: string,
		_message: Message,
		_sender: Agent,
		_fromUser: boolean,
		_targets: Agent[],
	): Pick<Receipt, "state" | "detail" | "via"> {
		return {
			state: "failed",
			detail: "messaging is not supported on SSH hosts",
			via: "pool",
		};
	}

	async ask(
		_q: AskRequest,
		_as?: Principal,
	): Promise<{
		answers: { machineId: string; response: AskResponse }[];
		missing: string[];
	}> {
		return { answers: [], missing: [] };
	}

	sender(): Agent | null {
		return null;
	}

	async actingOptions(): Promise<unknown> {
		return { supported: false, reason: "acting relay is not supported on SSH" };
	}

	async acting(): Promise<unknown> {
		return { ok: false, reason: "acting relay is not supported on SSH" };
	}

	machineIdOf(machine: string): string | null {
		if (this.states.has(machine)) return sshMachineId(machine);
		for (const state of this.states.values()) {
			if (state.host.label === machine || state.host.host === machine) {
				return sshMachineId(state.host.id);
			}
		}
		return null;
	}

	readonly transcripts: RemoteTranscripts = {
		page: async () => ({
			available: false,
			missing: "unsupported",
			events: [],
			cursor: null,
		}),
		image: async () => {
			throw new Error("transcript images are not supported on SSH hosts");
		},
		subscribe: () => () => {},
	};

	readonly approvals: RemoteApprovals = {
		approval: () => null,
		pendingFor: () => [],
		options: async () => ({ options: {} }),
		decide: async () => {
			throw new Error("approvals are not supported on SSH hosts");
		},
	};

	readonly attachments: RemoteAttachments = {
		progress: async (): Promise<AttachmentProgress> => {
			throw new Error("attachment upload is not supported on SSH hosts");
		},
		chunk: async (): Promise<AttachmentProgress> => {
			throw new Error("attachment upload is not supported on SSH hosts");
		},
		files: async (address, q): Promise<FileSearch> => {
			const resolved = this.resolveHostAndCwd(address);
			if (!resolved) {
				return {
					agent: address,
					available: false,
					reason: `unknown SSH host for "${address}"`,
					items: [],
				};
			}
			const controlDir = await this.getControlDir?.();
			return searchRemoteFiles(
				this.runner,
				resolved.state.host,
				resolved.cwd,
				q,
				{
					controlDir,
					agent: address,
				},
			);
		},
		tree: async (address, path): Promise<FileTree> => {
			const resolved = this.resolveHostAndCwd(address);
			if (!resolved) {
				return {
					agent: address,
					path,
					available: false,
					reason: `unknown SSH host for "${address}"`,
					entries: [],
				};
			}
			const controlDir = await this.getControlDir?.();
			return listRemoteFiles(
				this.runner,
				resolved.state.host,
				resolved.cwd,
				path,
				{
					controlDir,
					agent: address,
				},
			);
		},
		read: async (address, path): Promise<FileContent> => {
			const resolved = this.resolveHostAndCwd(address);
			if (!resolved) {
				return {
					agent: address,
					path,
					available: false,
					reason: `unknown SSH host for "${address}"`,
				};
			}
			const controlDir = await this.getControlDir?.();
			return readRemoteFile(
				this.runner,
				resolved.state.host,
				resolved.cwd,
				path,
				{
					controlDir,
					agent: address,
				},
			);
		},
		image: async () => {
			throw new Error("attachment image read is not supported on SSH hosts");
		},
	};

	readonly changes: RemoteChanges = {
		summary: async (address, mode: ChangesMode): Promise<ChangesSummary> => {
			const resolved = this.resolveHostAndCwd(address);
			if (!resolved) {
				return {
					agent: address,
					mode,
					available: false,
					reason: "unsupported",
					repo: null,
					root: null,
					branch: null,
					head: null,
					upstream: null,
					base: null,
					files: [],
					total: 0,
					truncated: false,
					added: 0,
					removed: 0,
					stamp: "ssh:missing",
				};
			}
			const controlDir = await this.getControlDir?.();
			return gitStatus(this.runner, resolved.state.host, resolved.cwd, {
				controlDir,
				agent: address,
				mode,
			});
		},
		file: async (
			address,
			mode: ChangesMode,
			path: string,
		): Promise<FileDiff> => {
			const resolved = this.resolveHostAndCwd(address);
			if (!resolved) {
				return {
					path,
					status: "modified",
					binary: false,
					tooLarge: false,
					patch: null,
					key: `${mode}:${path}`,
				};
			}
			const controlDir = await this.getControlDir?.();
			return gitDiff(
				this.runner,
				resolved.state.host,
				resolved.cwd,
				mode,
				path,
				{
					controlDir,
				},
			);
		},
		watch: () => () => {},
	};
}
