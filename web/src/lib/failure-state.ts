import type { FailureKind } from "../api/client.ts";

/** `reload`: a file of the app did not load, so only a reload repairs it. */
export type Failure = {
	kind: FailureKind;
	detail?: string;
	reload?: true;
} | null;

export type FailureEvent =
	| { type: "error"; kind: Exclude<FailureKind, "http">; detail?: string }
	/** The browser or the event stream has no connection. */
	| { type: "offline" }
	| { type: "fileMissing" }
	| { type: "recovered" };

/**
 * The next failure of the app. No access wins until the daemon answers: offline
 * shows the kept data, which a person without access must not see.
 */
export function failureNext(now: Failure, e: FailureEvent): Failure {
	if (e.type === "recovered") return null;
	if (now?.kind === "forbidden" && !(e.type === "error" && e.kind === now.kind))
		return now;
	switch (e.type) {
		case "error": {
			const { kind, detail } = e;
			return {
				kind,
				detail,
				...(now?.reload && kind !== "forbidden" ? { reload: true } : {}),
			};
		}
		case "offline":
			return now ?? { kind: "offline" };
		case "fileMissing":
			return { ...(now ?? { kind: "offline" }), reload: true };
	}
}
