import type { Store } from "../store.ts";

export const INTEREST_MS = 6 * 60 * 60_000;
const RECENT_MAX = 2000;

export class Interest {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly windowMs: number;
	private recent = new Map<string, number>();

	constructor(opts: {
		store: Store;
		now?: () => number;
		windowMs?: number;
	}) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.windowMs = opts.windowMs ?? INTEREST_MS;
	}

	note(agentId: string) {
		if (!agentId || agentId.length > 400) return;
		const now = this.now();
		const last = this.recent.get(agentId);
		if (last !== undefined && now - last < 60_000) return;
		this.recent.set(agentId, now);
		if (this.recent.size > RECENT_MAX) this.recent.clear();
		const db = this.store.db;
		db.prepare(
			`INSERT INTO agent_interest (agent_id, at) VALUES (?, ?)
			 ON CONFLICT(agent_id) DO UPDATE SET at = excluded.at`,
		).run(agentId, now);
		db.prepare("DELETE FROM agent_interest WHERE at < ?").run(
			now - this.windowMs,
		);
	}

	has(agentId: string): boolean {
		const r = this.store.db
			.prepare("SELECT at FROM agent_interest WHERE agent_id = ?")
			.get(agentId) as { at: number } | undefined;
		return r !== undefined && this.now() - Number(r.at) <= this.windowMs;
	}
}
