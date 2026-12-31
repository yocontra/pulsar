import type { PluginStatus } from "./kernel.ts";

export type PluginState =
	| { state: "disabled" }
	| { state: "loading" }
	/** Only this state has hooks that run. */
	| { state: "active"; startedAt: number }
	| { state: "failed"; error: string; failedAt: number }
	/** It starts when the plugin `requires` becomes active. */
	| { state: "waiting"; requires: string; failedAt: number };

export type PluginEvent =
	| { type: "load" }
	| { type: "started"; at: number }
	| { type: "failed"; error: string; at: number }
	/** A plugin that this one requires is not active. */
	| { type: "requirement-missing"; requires: string; at: number }
	/** The hooks are gone. */
	| { type: "stopped" };

/** The next state, or null when the event is not allowed. */
//@ verify
//@ ensures \result !== null && \result.state === "active" ==> state.state === "loading" && event.type === "started"
//@ ensures state.state === "active" && event.type === "load" ==> \result === null
//@ ensures state.state === "loading" && (event.type === "load" || event.type === "stopped") ==> \result === null
//@ ensures \result !== null && \result.state === "failed" ==> state.state === "loading"
//@ ensures event.type === "requirement-missing" && \result !== null ==> \result.state === "waiting" && \result.requires === event.requires
export function pluginTransition(
	state: PluginState,
	event: PluginEvent,
): PluginState | null {
	switch (event.type) {
		case "load":
			// An active plugin must stop first, or its hooks run twice.
			return state.state === "active" || state.state === "loading"
				? null
				: { state: "loading" };
		case "started":
			return state.state === "loading"
				? { state: "active", startedAt: event.at }
				: null;
		case "failed":
			return state.state === "loading"
				? { state: "failed", error: event.error, failedAt: event.at }
				: null;
		case "requirement-missing":
			return state.state === "loading" || state.state === "active"
				? { state: "waiting", requires: event.requires, failedAt: event.at }
				: null;
		case "stopped":
			return state.state === "loading" ? null : { state: "disabled" };
	}
}

/** The status that clients see. */
export function pluginStatus(state: PluginState): PluginStatus {
	if (state.state !== "waiting") return state;
	return {
		state: "failed",
		error: `required plugin "${state.requires}" is not active`,
		failedAt: state.failedAt,
	};
}
