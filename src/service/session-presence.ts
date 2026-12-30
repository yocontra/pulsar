import type { SessionViewerInfo } from "../http/wire/collab.ts";

interface ViewerEntry {
	name: string;
	count: number;
	since: number;
}

export interface SessionPresenceResult {
	viewers: SessionViewerInfo[];
	changed: boolean;
}

export interface SessionPresenceOptions {
	now?: () => number;
	onChange?: (session: string, viewers: SessionViewerInfo[]) => void;
}

/**
 * Pure in-memory tracker for live viewers subscribed to a session.
 * Uses per-login reference counting so multiple browser tabs do not flicker.
 * Performs zero database writes.
 */
export class SessionPresenceTracker {
	private readonly sessions = new Map<string, Map<string, ViewerEntry>>();
	private readonly now: () => number;
	onChange?: (session: string, viewers: SessionViewerInfo[]) => void;

	constructor(opts: SessionPresenceOptions = {}) {
		this.now = opts.now ?? (() => Date.now());
		this.onChange = opts.onChange;
	}

	join(session: string, login: string, name?: string): SessionPresenceResult {
		let members = this.sessions.get(session);
		if (!members) {
			members = new Map();
			this.sessions.set(session, members);
		}
		const cleanName = (name ?? "").trim() || login;
		const existing = members.get(login);
		let changed = false;
		if (existing) {
			existing.count += 1;
			if (name?.trim() && existing.name !== cleanName) {
				existing.name = cleanName;
			}
		} else {
			members.set(login, {
				name: cleanName,
				count: 1,
				since: this.now(),
			});
			changed = true;
		}
		const viewers = this.snapshot(members);
		if (changed) this.onChange?.(session, viewers);
		return { viewers, changed };
	}

	leave(session: string, login: string): SessionPresenceResult {
		const members = this.sessions.get(session);
		if (!members) return { viewers: [], changed: false };
		const existing = members.get(login);
		if (!existing) return { viewers: this.snapshot(members), changed: false };

		let changed = false;
		existing.count -= 1;
		if (existing.count <= 0) {
			members.delete(login);
			changed = true;
			if (members.size === 0) this.sessions.delete(session);
		}
		const viewers = this.sessions.has(session) ? this.snapshot(members) : [];
		if (changed) this.onChange?.(session, viewers);
		return { viewers, changed };
	}

	list(session: string): SessionViewerInfo[] {
		const members = this.sessions.get(session);
		return members ? this.snapshot(members) : [];
	}

	clear() {
		this.sessions.clear();
	}

	private snapshot(members: Map<string, ViewerEntry>): SessionViewerInfo[] {
		return [...members.entries()]
			.map(([login, entry]) => ({
				login,
				name: entry.name,
				count: entry.count,
				since: entry.since,
			}))
			.sort((a, b) => a.since - b.since || a.login.localeCompare(b.login));
	}
}
