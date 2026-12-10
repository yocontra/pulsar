import { agentIdOf, type Caller, type Role } from "./caller.ts";

/** Replaced extension connections one agent keeps open (see `retire`). */
export const MAX_RETIRED = 4;

/**
 * Callers attached to the service, with the role each one said hello as.
 * An agent's live sessions are the callers whose principal is that agent;
 * they are indexed by agent id (`bind` after a principal changes), so
 * lookups stay cheap however many connections are open.
 */
export class Sessions {
	private readonly nativeHosts = new WeakMap<Caller, string>();
	private readonly capabilities = new WeakMap<Caller, readonly string[]>();
	private roles = new Map<Caller, Role | null>();
	private byAgent = new Map<string, Set<Caller>>();
	private agentOf = new Map<Caller, string>();
	/** Old extension connections a same-process reconnect replaced, oldest first. */
	private retired = new Map<string, Caller[]>();
	private _version = 0;

	/** Monotonic version incremented whenever bound sessions or roles change. */
	get version(): number {
		return this._version;
	}

	add(caller: Caller) {
		this.roles.set(caller, null);
		this.bind(caller);
	}

	remove(caller: Caller) {
		this.roles.delete(caller);
		const id = this.agentOf.get(caller);
		this.unindex(caller);
		if (id !== undefined) {
			const list = this.retired.get(id)?.filter((c) => c !== caller);
			if (list?.length) this.retired.set(id, list);
			else this.retired.delete(id);
		}
		this._version++;
	}

	has(caller: Caller) {
		return this.roles.has(caller);
	}

	role(caller: Caller): Role | null {
		return this.roles.get(caller) ?? null;
	}

	setRole(caller: Caller, role: Role) {
		if (this.roles.has(caller)) {
			this.roles.set(caller, role);
			this._version++;
		}
	}

	/** Re-files a caller under its current principal's agent (after hello). */
	bind(
		caller: Caller,
		capabilities: readonly string[] = [],
		nativeHostToken?: string,
	) {
		if (!this.roles.has(caller)) return;
		if (
			this.role(caller) === "mcp" &&
			typeof nativeHostToken === "string" &&
			nativeHostToken.length === 36
		)
			this.nativeHosts.set(caller, nativeHostToken);
		else this.nativeHosts.delete(caller);
		if (this.role(caller) === "extension" || this.role(caller) === "wake")
			this.capabilities.set(caller, capabilities);
		else this.capabilities.delete(caller);
		this.unindex(caller);
		const id = agentIdOf(caller.principal);
		if (!id) return;
		this.agentOf.set(caller, id);
		let set = this.byAgent.get(id);
		if (!set) {
			set = new Set();
			this.byAgent.set(id, set);
		}
		set.add(caller);
		this._version++;
	}

	private unindex(caller: Caller) {
		const old = this.agentOf.get(caller);
		if (old === undefined) return;
		this.agentOf.delete(caller);
		const set = this.byAgent.get(old);
		set?.delete(caller);
		if (set?.size === 0) this.byAgent.delete(old);
		this._version++;
	}

	/** Fast allocation-free check for whether `agentId` has a caller with `role`. */
	hasRole(agentId: string, role: Role): boolean {
		const set = this.byAgent.get(agentId);
		if (!set) return false;
		for (const c of set) if (this.roles.get(c) === role) return true;
		return false;
	}

	/** Every caller speaking as this agent (MCP, extension, borrowing CLI). */
	forAgent(agentId: string): Caller[] {
		return [...(this.byAgent.get(agentId) ?? [])];
	}

	/** The agent's extension connection, which can push into its session. */
	extensionFor(agentId: string): Caller | undefined {
		for (const c of this.byAgent.get(agentId) ?? [])
			if (this.roles.get(c) === "extension") return c;
		return undefined;
	}

	supports(
		caller: Caller,
		capability:
			| "steer"
			| "stop"
			| "wake-children"
			| "inbox"
			| "commands"
			| "skills",
	) {
		return this.capabilities.get(caller)?.includes(capability) === true;
	}

	ownsNativeHost(agentId: string, token: string | undefined) {
		return (
			!!token &&
			this.forAgent(agentId).some(
				(c) => this.role(c) === "mcp" && this.nativeHosts.get(c) === token,
			)
		);
	}

	wakeFor(agentId: string): Caller | undefined {
		return this.forAgent(agentId).find((c) => this.role(c) === "wake");
	}

	/**
	 * An agent's old extension connection, replaced by a newer one from the
	 * same process: it stays open (a 1.x client may still read from it) as an
	 * mcp connection, but an agent keeps at most MAX_RETIRED of them. Returns
	 * the ones past that, oldest first, for the caller to close.
	 */
	retire(agentId: string, caller: Caller): Caller[] {
		this.setRole(caller, "mcp");
		const list = [...(this.retired.get(agentId) ?? []), caller];
		const over = list.splice(0, Math.max(0, list.length - MAX_RETIRED));
		this.retired.set(agentId, list);
		return over;
	}

	get size() {
		return this.roles.size;
	}
}
