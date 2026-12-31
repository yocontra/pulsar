import type { LaunchState, LaunchStep } from "../http/wire.ts";

/** A final step never changes. */
//@ verify
//@ ensures \result <==> step === "done" || step === "failed"
export function isFinalStep(step: LaunchStep): boolean {
	switch (step) {
		case "done":
		case "failed":
			return true;
		case "worktree":
		case "starting":
		case "waiting":
		case "terminal":
		case "sending":
			return false;
	}
}

/** What this machine knows about a launch on another machine. */
export interface FollowedLaunch {
	step: LaunchStep;
	updatedAt: number;
	reconnecting: boolean;
}

export type FollowEvent =
	/** The other machine reported its state. Replies can arrive out of order. */
	| { type: "report"; step: LaunchStep; updatedAt: number }
	/** The other machine does not answer. */
	| { type: "lost" };

/** The next view of a remote launch, or null when the event changes nothing. */
//@ verify
//@ ensures held.step === "done" || held.step === "failed" ==> \result === null
//@ ensures \result !== null ==> \result.updatedAt >= held.updatedAt
//@ ensures event.type === "report" && event.updatedAt < held.updatedAt ==> \result === null
//@ ensures \result !== null ==> (\result.reconnecting <==> event.type === "lost")
//@ ensures event.type === "lost" && \result !== null ==> \result.step === held.step && \result.updatedAt === held.updatedAt
export function followTransition(
	held: FollowedLaunch,
	event: FollowEvent,
): FollowedLaunch | null {
	if (isFinalStep(held.step)) return null;
	switch (event.type) {
		case "report":
			// A restart gives a final step without a new time, so accept equal times.
			if (event.updatedAt < held.updatedAt) return null;
			return {
				step: event.step,
				updatedAt: event.updatedAt,
				reconnecting: false,
			};
		case "lost":
			return { ...held, reconnecting: true };
	}
}

/**
 * How a saved launch ended when the daemon that ran it is gone:
 * `done`, or `failed` with an unknown result for the agent or for the message.
 */
export function endAfterRestart(
	saved: Pick<LaunchState, "step" | "sent" | "prompt" | "agentId">,
): "done" | "agent-unknown" | "message-unknown" {
	if (saved.sent && saved.agentId) return "done";
	return saved.prompt && saved.step === "sending" && !saved.sent
		? "message-unknown"
		: "agent-unknown";
}
