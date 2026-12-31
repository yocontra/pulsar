import type { WatcherRunStatus } from "../http/wire.ts";

export type WatcherRunState =
	/** Before the first attempt, or in the pause before the next one. */
	| { phase: "waiting"; attempts: number; lastError: string | null }
	| { phase: "running"; attempts: number }
	| {
			phase: "finished";
			attempts: number;
			status: "ok" | "skipped" | "failed";
			detail: string | null;
	  };

export type WatcherRunEvent =
	| { type: "start" }
	/** The watcher was paused or deleted. */
	| { type: "stop" }
	/** `error` can be tried again. `failed` ends the run. */
	| {
			type: "result";
			status: WatcherRunStatus;
			detail: string | null;
			attemptsLeft: boolean;
	  };

/** The next state of a watcher run, or null when the event is not allowed. */
export function watcherRunTransition(
	state: WatcherRunState,
	event: WatcherRunEvent,
): WatcherRunState | null {
	switch (event.type) {
		case "start":
			if (state.phase !== "waiting") return null;
			return { phase: "running", attempts: state.attempts + 1 };
		case "stop":
			if (state.phase !== "waiting") return null;
			return {
				phase: "finished",
				attempts: state.attempts,
				status: "failed",
				detail: state.lastError ?? "watcher execution failed",
			};
		case "result": {
			if (state.phase !== "running") return null;
			const { attempts } = state;
			switch (event.status) {
				case "ok":
				case "skipped":
					return {
						phase: "finished",
						attempts,
						status: event.status,
						detail: event.detail,
					};
				case "error":
					if (event.attemptsLeft)
						return {
							phase: "waiting",
							attempts,
							lastError: event.detail ?? event.status,
						};
					return failed(attempts, event.detail ?? event.status);
				case "failed":
					return failed(attempts, event.detail ?? event.status);
			}
		}
	}
}

function failed(attempts: number, detail: string): WatcherRunState {
	return { phase: "finished", attempts, status: "failed", detail };
}
