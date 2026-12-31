import type { AppStatus } from "../types.ts";

type Mode = "local" | "remote";

interface Failure {
	error: string;
	tailscale: boolean;
	attempt: number;
	/** Time of the first failure in this series. */
	since: number;
	retryAt: number;
}

/** What the web app host does. `key` names the transport. */
export type HostState =
	| { state: "off" }
	/** `failure` is the last failed try of the same transport. */
	| { state: "starting"; key: string; mode: Mode; failure: Failure | null }
	| {
			state: "serving";
			key: string;
			url: string;
			hosts: string[];
			mode?: Mode;
	  }
	/** A local transport failed. The next change tries again. */
	| { state: "error"; error: string }
	/** `due`: the timer ended, so the next start can go. */
	| { state: "retrying"; key: string; due: boolean; failure: Failure }
	| { state: "closed" };

export type HostEvent =
	| { type: "open" }
	| { type: "start"; key: string; mode: Mode }
	| { type: "served"; url: string; hosts: string[]; mode?: Mode }
	| { type: "local-failed"; error: string }
	| {
			type: "remote-failed";
			error: string;
			tailscale: boolean;
			at: number;
			delay: number;
	  }
	| { type: "due" }
	/** The transport is closed, and no other one starts yet. */
	| { type: "stopped" }
	| { type: "close" };

/** The next state, or null when the event is not allowed. */
export function hostTransition(
	host: HostState,
	event: HostEvent,
): HostState | null {
	switch (event.type) {
		case "open":
			return host.state === "closed" ? { state: "off" } : null;
		case "start": {
			if (host.state === "closed") return null;
			// Starts run one at a time, so a second one means that the first broke.
			const same =
				(host.state === "retrying" || host.state === "starting") &&
				host.key === event.key;
			if (same && host.state === "retrying" && !host.due) return null;
			return {
				state: "starting",
				key: event.key,
				mode: event.mode,
				// The delay and start time of another transport do not apply here.
				failure: same ? host.failure : null,
			};
		}
		case "served":
			if (host.state !== "starting") return null;
			return {
				state: "serving",
				key: host.key,
				url: event.url,
				hosts: event.hosts,
				...(event.mode ? { mode: event.mode } : {}),
			};
		case "local-failed":
			return host.state === "starting"
				? { state: "error", error: event.error }
				: null;
		case "remote-failed":
			if (host.state !== "starting") return null;
			return {
				state: "retrying",
				key: host.key,
				due: false,
				failure: {
					error: event.error,
					tailscale: event.tailscale,
					attempt: (host.failure?.attempt ?? 0) + 1,
					since: host.failure?.since ?? event.at,
					retryAt: event.at + event.delay,
				},
			};
		case "due":
			return host.state === "retrying" ? { ...host, due: true } : null;
		case "stopped":
			return host.state === "closed" ? null : { state: "off" };
		case "close":
			return { state: "closed" };
	}
}

/** The status that clients see. */
export function hostStatus(host: HostState): AppStatus {
	switch (host.state) {
		case "off":
		case "closed":
			return { state: "off" };
		case "starting":
			// The app stays "retrying" while it tries again.
			return host.failure
				? { state: "retrying", ...host.failure }
				: { state: "starting", mode: host.mode };
		case "serving": {
			const { key: _, ...status } = host;
			return status;
		}
		case "error":
			return { state: "error", error: host.error, mode: "local" };
		case "retrying":
			return { state: "retrying", ...host.failure };
	}
}
