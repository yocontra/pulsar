import type { LaneTaskStatus } from "../http/wire.ts";

export type LaneTaskEvent =
	| { type: "claim" }
	| { type: "heartbeat" }
	| { type: "complete" }
	| { type: "fail"; attemptsLeft: boolean }
	| { type: "release" }
	| { type: "block" }
	| { type: "unblock" }
	| { type: "reopen" }
	| { type: "requeue" }
	| { type: "cancel" }
	/** The owner is gone, or its lease expired. */
	| { type: "reclaim"; attemptsLeft: boolean };

/** The next status of a lane task, or null when the event is not allowed. */
//@ verify
//@ ensures status === "done" && event.type !== "requeue" ==> \result === null
//@ ensures status === "cancelled" && event.type !== "requeue" && event.type !== "cancel" ==> \result === null
//@ ensures \result === "claimed" ==> status === "claimed" || (status === "pending" && event.type === "claim")
//@ ensures status === "claimed" && event.type === "claim" ==> \result === null
//@ ensures status === "failed" && \result === "pending" ==> event.type === "reopen" || event.type === "requeue"
//@ ensures (event.type === "fail" || event.type === "reclaim") && !event.attemptsLeft ==> \result !== "pending"
export function laneTransition(
	status: LaneTaskStatus,
	event: LaneTaskEvent,
): LaneTaskStatus | null {
	switch (event.type) {
		case "claim":
			return status === "pending" ? "claimed" : null;
		case "heartbeat":
			return status === "claimed" ? "claimed" : null;
		case "complete":
			return isOpen(status) ? "done" : null;
		case "fail":
			if (!isOpen(status)) return null;
			return event.attemptsLeft ? "pending" : "failed";
		case "release":
			return status === "claimed" ? "pending" : null;
		case "block":
			return isOpen(status) ? "blocked" : null;
		case "unblock":
			return status === "blocked" ? "pending" : null;
		case "reopen":
			return status === "failed" ? "pending" : null;
		case "requeue":
			// The operator can start any task again, also a finished or claimed one.
			return "pending";
		case "cancel":
			return status === "done" ? null : "cancelled";
		case "reclaim":
			if (status !== "claimed") return null;
			return event.attemptsLeft ? "pending" : "failed";
	}
}

/** The task waits for a worker or has one. */
//@ verify
//@ ensures \result <==> (status === "pending" || status === "claimed")
function isOpen(status: LaneTaskStatus): boolean {
	return status === "pending" || status === "claimed";
}
