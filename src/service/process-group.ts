import type { ChildProcess } from "node:child_process";

/** Value for the spawn option `detached`: the child leads its own group. */
export const OWN_GROUP = process.platform !== "win32";

/** How long to wait for `exit` or `close` after a SIGKILL before the caller settles. */
export const KILL_GRACE_MS = 1000;

/**
 * Signal a child that was spawned with `detached: OWN_GROUP` together with its
 * descendants. A signal to the child alone leaves the descendants running, and
 * they keep its stdio pipes open.
 */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
	if (OWN_GROUP && child.pid) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch {}
	}
	child.kill(signal);
}
