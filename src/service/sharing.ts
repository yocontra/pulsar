import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import { archiveAddress } from "./session-history.ts";

interface SharingState {
	shared: boolean;
	revision: number;
}

/** The home daemon owns this setting. The key names a conversation, never a reusable PID or a folder. */
export class SessionSharing {
	private readonly store: Store;
	/** Identity of the operator who owns local launches. Set by the server. */
	homeOperator: string | null = null;
	private readonly published = new Map<
		string,
		{ operator: string; revision: number }
	>();
	private _version = 0;

	get version(): number {
		return this._version;
	}
	constructor(store: Store) {
		this.store = store;
		for (const row of store.all(
			"SELECT session,operator,revision FROM session_sharing WHERE shared=1",
		))
			this.published.set(String(row.session), {
				operator: String(row.operator),
				revision: Number(row.revision),
			});
	}

	supported(agent: Agent) {
		return (
			!!archiveAddress(agent) && !agent.meta.machineId && !isFolderGuess(agent)
		);
	}

	private key(agent: Agent) {
		const key = archiveAddress(agent);
		if (!key || agent.meta.machineId || isFolderGuess(agent))
			fail(
				"unsupported",
				"Sharing requires a local session with a confirmed conversation ID",
			);
		return key;
	}

	get(agent: Agent, operator: string): SharingState {
		const row = this.store.one(
			"SELECT shared, revision FROM session_sharing WHERE session=? AND operator=?",
			this.key(agent),
			operator,
		);
		return { shared: row?.shared === 1, revision: Number(row?.revision ?? 0) };
	}

	any(operator: string): boolean {
		return !!this.store.one(
			"SELECT 1 FROM session_sharing WHERE operator=? AND shared=1 LIMIT 1",
			operator,
		);
	}

	marked(agent: Agent): boolean {
		const key = archiveAddress(agent);
		return !!key && this.published.has(key);
	}

	visible(
		agent: Agent,
		operator: string,
		revision?: number,
	): SharingState | null {
		if (!this.supported(agent)) return null;
		const record = this.published.get(this.key(agent));
		if (!record || record.operator !== operator) return null;
		const state = { shared: true, revision: record.revision };
		return revision === undefined || revision === state.revision ? state : null;
	}

	change(
		agent: Agent,
		operator: string,
		requested: boolean,
		revision: number,
		actor: string,
	): SharingState {
		const key = this.key(agent);
		const current = this.store.transaction(() => {
			const prior = this.store.one(
				"SELECT operator, shared, revision FROM session_sharing WHERE session=?",
				key,
			);
			if (prior && prior.operator !== operator)
				fail("forbidden", "Only the session owner can change sharing");
			const state = {
				shared: prior?.shared === 1,
				revision: Number(prior?.revision ?? 0),
			};
			if (state.revision !== revision)
				fail("conflict", "The sharing setting changed. Refresh and try again.");
			if (state.shared !== requested) {
				this.store.revokeSessionDeliveries(agent.id);
				state.shared = requested;
				state.revision = Number(
					this.store.one(
						"SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM session_sharing",
					)!.next,
				);
				this.store.run(
					`INSERT INTO session_sharing(session, operator, shared, revision) VALUES(?,?,?,?)
					ON CONFLICT(session) DO UPDATE SET shared=excluded.shared, revision=excluded.revision`,
					key,
					operator,
					Number(requested),
					state.revision,
				);
				this.store.audit({
					principal: actor,
					op: "agents.sharing",
					target: key,
					detail: JSON.stringify(state),
					ok: true,
				});
			}
			return state;
		});
		if (current.shared)
			this.published.set(key, { operator, revision: current.revision });
		else this.published.delete(key);
		this._version++;
		return current;
	}
}
