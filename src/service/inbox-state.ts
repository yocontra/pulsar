import type { InboxEntryState } from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";

export interface InboxStateOptions {
	store: Store;
	now?: () => number;
}

function reqKey(value: string, label: string): string {
	const trimmed = value.trim();
	if (!trimmed) fail("bad_request", `${label} is required.`);
	return trimmed;
}

export class InboxStateService {
	private readonly store: Store;
	private readonly now: () => number;

	constructor(opts: InboxStateOptions) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
	}

	get(actorId: string, targetKey: string): InboxEntryState | null {
		return this.store.getInboxState(
			reqKey(actorId, "actorId"),
			reqKey(targetKey, "targetKey"),
		);
	}

	list(actorId: string): InboxEntryState[] {
		return this.store.listInboxState(reqKey(actorId, "actorId"));
	}

	follow(actorId: string, targetKey: string): InboxEntryState {
		return this.store.upsertInboxState(
			reqKey(actorId, "actorId"),
			reqKey(targetKey, "targetKey"),
			{ following: true },
			this.now(),
		);
	}

	unfollow(actorId: string, targetKey: string): InboxEntryState {
		return this.store.upsertInboxState(
			reqKey(actorId, "actorId"),
			reqKey(targetKey, "targetKey"),
			{ following: false },
			this.now(),
		);
	}

	snooze(actorId: string, targetKey: string, untilMs: number): InboxEntryState {
		if (!Number.isFinite(untilMs)) {
			fail("bad_request", "snooze untilMs must be a finite timestamp.");
		}
		return this.store.upsertInboxState(
			reqKey(actorId, "actorId"),
			reqKey(targetKey, "targetKey"),
			{ snoozedUntil: Math.trunc(untilMs) },
			this.now(),
		);
	}

	unsnooze(actorId: string, targetKey: string): InboxEntryState {
		return this.store.upsertInboxState(
			reqKey(actorId, "actorId"),
			reqKey(targetKey, "targetKey"),
			{ snoozedUntil: null },
			this.now(),
		);
	}

	setUnreadFrom(
		actorId: string,
		targetKey: string,
		cursor: string | null,
	): InboxEntryState {
		return this.store.upsertInboxState(
			reqKey(actorId, "actorId"),
			reqKey(targetKey, "targetKey"),
			{ unreadFrom: cursor === null ? null : cursor.trim() || null },
			this.now(),
		);
	}

	isSnoozed(actorId: string, targetKey: string, now = this.now()): boolean {
		const entry = this.store.getInboxState(actorId.trim(), targetKey.trim());
		return (
			entry !== null && entry.snoozedUntil !== null && entry.snoozedUntil > now
		);
	}

	/**
	 * Determines whether `actorId` should receive notifications for `targetKey`.
	 * Rule: unfollowing a thread silences it inside a followed room EXCEPT on
	 * direct `@mention`. Active snooze also silences non-mentioned notifications.
	 */
	isFollowing(
		actorId: string,
		targetKey: string,
		opts?: { roomKey?: string; mentioned?: boolean; now?: number },
	): boolean {
		if (opts?.mentioned === true) return true;
		const ts = opts?.now ?? this.now();
		const entry = this.store.getInboxState(actorId.trim(), targetKey.trim());
		if (entry) {
			if (entry.snoozedUntil !== null && entry.snoozedUntil > ts) return false;
			if (entry.following === false) return false;
			if (entry.following === true) return true;
		}
		if (opts?.roomKey) {
			const room = this.store.getInboxState(
				actorId.trim(),
				opts.roomKey.trim(),
			);
			if (room) {
				if (room.snoozedUntil !== null && room.snoozedUntil > ts) return false;
				if (room.following !== null) return room.following;
			}
		}
		return true;
	}
}
