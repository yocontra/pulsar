import { RpcError } from "../rpc.ts";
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

	/** Monotonic version incremented when session sharing changes. */
	get version(): number {
		return this._version;
	}
	constructor(store: Store) {
		this.store = store;
		for (const row of store.db
			.prepare(
				"SELECT session,operator,revision FROM session_sharing WHERE shared=1",
			)
			.all())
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
			throw new RpcError(
				"unsupported",
				"Sharing requires a local session with a confirmed conversation ID",
			);
		return key;
	}

	get(agent: Agent, operator: string): SharingState {
		const row = this.store.db
			.prepare(
				"SELECT shared, revision FROM session_sharing WHERE session=? AND operator=?",
			)
			.get(this.key(agent), operator);
		return { shared: row?.shared === 1, revision: Number(row?.revision ?? 0) };
	}

	any(operator: string): boolean {
		return !!this.store.db
			.prepare(
				"SELECT 1 FROM session_sharing WHERE operator=? AND shared=1 LIMIT 1",
			)
			.get(operator);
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
		const db = this.store.db;
		db.exec("BEGIN IMMEDIATE");
		try {
			const prior = db
				.prepare(
					"SELECT operator, shared, revision FROM session_sharing WHERE session=?",
				)
				.get(key);
			if (prior && prior.operator !== operator)
				throw new RpcError(
					"forbidden",
					"Only the session owner can change sharing",
				);
			const current = {
				shared: prior?.shared === 1,
				revision: Number(prior?.revision ?? 0),
			};
			if (current.revision !== revision)
				throw new RpcError(
					"conflict",
					"The sharing setting changed. Refresh and try again.",
				);
			if (current.shared !== requested) {
				this.store.revokeSessionDeliveries(agent.id);
				current.shared = requested;
				current.revision = Number(
					db
						.prepare(
							"SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM session_sharing",
						)
						.get()!.next,
				);
				db.prepare(`INSERT INTO session_sharing(session, operator, shared, revision) VALUES(?,?,?,?)
					ON CONFLICT(session) DO UPDATE SET shared=excluded.shared, revision=excluded.revision`).run(
					key,
					operator,
					Number(requested),
					current.revision,
				);
				this.store.audit({
					principal: actor,
					op: "agents.sharing",
					target: key,
					detail: JSON.stringify(current),
					ok: true,
				});
			}
			db.exec("COMMIT");
			if (current.shared)
				this.published.set(key, { operator, revision: current.revision });
			else this.published.delete(key);
			this._version++;
			return current;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}
}
