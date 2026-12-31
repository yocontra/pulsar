/** Where the deletion of the saved data of a sensitive session stands. */
export type PurgePhase =
	/** The agent was told to disconnect, and the request waits for it. */
	| "waiting"
	/** The process can still write. Delete the data again and again. */
	| "lingering"
	/** The process writes no more. Delete the data one last time. */
	| "closed"
	| "done";

export type PurgeEvent =
	| { type: "disconnected" }
	| { type: "timeout" }
	/** The daemon that waited for the agent is gone. */
	| { type: "daemon-start" }
	| { type: "purged"; processAlive: boolean };

/** The next phase, or null when the event is not allowed. */
//@ verify
//@ ensures phase === "done" ==> \result === null
//@ ensures \result === "done" ==> phase === "closed" && event.type === "purged"
//@ ensures \result !== "waiting"
//@ ensures phase === "lingering" && event.type === "purged" && event.processAlive ==> \result === "lingering"
//@ ensures phase === "closed" && \result !== null ==> \result === "closed" || \result === "done"
//@ ensures event.type === "daemon-start" && phase !== "done" ==> \result === "lingering" || \result === "closed"
export function purgeTransition(
	phase: PurgePhase,
	event: PurgeEvent,
): PurgePhase | null {
	switch (phase) {
		case "waiting":
			switch (event.type) {
				case "disconnected":
					return "closed";
				case "timeout":
				case "daemon-start":
					return "lingering";
				case "purged":
					return null;
			}
			break;
		case "lingering":
			switch (event.type) {
				case "purged":
					// The end of the process can add a last line after this deletion.
					return event.processAlive ? "lingering" : "closed";
				case "daemon-start":
					return "lingering";
				case "disconnected":
				case "timeout":
					return null;
			}
			break;
		case "closed":
			switch (event.type) {
				case "purged":
					return "done";
				case "daemon-start":
					return "closed";
				case "disconnected":
				case "timeout":
					return null;
			}
			break;
		case "done":
			return null;
	}
}
