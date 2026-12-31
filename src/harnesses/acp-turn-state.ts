/**
 * The root turn of an ACP bridge. A turn that Pulsar started sends a prompt.
 * A detached turn has no prompt: the provider made output on its own.
 */
export type TurnPhase =
	/** The prompt left the queue, but the provider does not have it yet. */
	| "preparing"
	/** The provider runs the prompt. */
	| "running"
	/** The provider answered, and the bridge finishes the turn. */
	| "settling"
	/** The prompt ended, but the prompt that steered it still runs. */
	| "steered"
	| "detached"
	/** A detached turn that ended, but a permission request is still open. */
	| "detached-ended";

export type TurnEvent =
	| "start"
	| "sent"
	/** The provider answered the prompt, or the prompt failed. */
	| "answered"
	| "steer-started"
	| "steer-ended"
	/** The provider made output outside a prompt. */
	| "output"
	/** The provider has no more output outside a prompt. */
	| "quiet"
	| "finished";

/** The next phase, or null when the event is not allowed in this phase. */
export function nextTurn(
	phase: TurnPhase | "idle",
	event: TurnEvent,
): TurnPhase | "idle" | null {
	switch (event) {
		case "start":
			return phase === "idle" ? "preparing" : null;
		case "sent":
			return phase === "preparing" ? "running" : null;
		case "answered":
			// A prompt can fail before it is sent.
			return phase === "preparing" || phase === "running" ? "settling" : null;
		case "steer-started":
			return phase === "settling" ? "steered" : null;
		case "steer-ended":
			return phase === "steered" ? "settling" : null;
		case "output":
			return phase === "idle" || isDetached(phase) ? "detached" : null;
		case "quiet":
			return isDetached(phase) ? "detached-ended" : null;
		case "finished":
			return phase === "settling" || isDetached(phase) ? "idle" : null;
	}
}

export function isDetached(phase: TurnPhase | "idle" | undefined): boolean {
	return phase === "detached" || phase === "detached-ended";
}

/** Whether a Stop has something to stop at the provider. */
export function canStopTurn(phase: TurnPhase | undefined): boolean {
	return phase === "running" || phase === "steered" || isDetached(phase);
}

/** Whether a message can still join the running prompt. */
export function canSteerTurn(
	phase: TurnPhase | "idle" | undefined,
	cancelled: boolean,
): boolean {
	return phase === "running" && !cancelled;
}

export interface QueueGate {
	ready: boolean;
	stopping: boolean;
	switchingConfig: boolean;
	steering: boolean;
	phase: TurnPhase | "idle";
	cancelled: boolean;
}

/** What the bridge can do with the next queued prompt. */
export function queueAction(gate: QueueGate): "wait" | "steer" | "start" {
	if (!gate.ready || gate.stopping || gate.switchingConfig || gate.steering)
		return "wait";
	if (gate.phase === "idle") return "start";
	return canSteerTurn(gate.phase, gate.cancelled) ? "steer" : "wait";
}
