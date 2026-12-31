import { describe, expect, test } from "bun:test";
import {
	type HostEvent,
	type HostState,
	hostStatus,
	hostTransition,
} from "../src/transport/host-state.ts";

const URL = "http://localhost:1";
const failure = {
	error: "boom",
	tailscale: false,
	attempt: 1,
	since: 100,
	retryAt: 105,
};
const off: HostState = { state: "off" };
const starting: HostState = {
	state: "starting",
	key: "a",
	mode: "remote",
	failure: null,
};
const again: HostState = { ...starting, failure };
const serving: HostState = { state: "serving", key: "a", url: URL, hosts: [] };
const error: HostState = { state: "error", error: "boom" };
const retrying: HostState = {
	state: "retrying",
	key: "a",
	due: false,
	failure,
};
const due: HostState = { ...retrying, due: true };
const closed: HostState = { state: "closed" };
const startB: HostState = { ...starting, key: "b" };
const second: HostState = {
	...retrying,
	failure: { ...failure, attempt: 2, retryAt: 205 },
};
const first: HostState = {
	...retrying,
	failure: { ...failure, since: 200, retryAt: 205 },
};
const no = null;

const STATES = [off, starting, again, serving, error, retrying, due, closed];

/** One column for each state, in the order of STATES. */
const TABLE: [HostEvent, (HostState | null)[]][] = [
	[{ type: "open" }, [no, no, no, no, no, no, no, off]],
	[
		{ type: "start", key: "a", mode: "remote" },
		[starting, starting, again, starting, starting, no, again, no],
	],
	[
		{ type: "start", key: "b", mode: "remote" },
		[startB, startB, startB, startB, startB, startB, startB, no],
	],
	[
		{ type: "served", url: URL, hosts: [] },
		[no, serving, serving, no, no, no, no, no],
	],
	[
		{ type: "local-failed", error: "boom" },
		[no, error, error, no, no, no, no, no],
	],
	[
		{
			type: "remote-failed",
			error: "boom",
			tailscale: false,
			at: 200,
			delay: 5,
		},
		[no, first, second, no, no, no, no, no],
	],
	[{ type: "due" }, [no, no, no, no, no, due, due, no]],
	[{ type: "stopped" }, [off, off, off, off, off, off, off, no]],
	[
		{ type: "close" },
		[closed, closed, closed, closed, closed, closed, closed, closed],
	],
];

describe("web app host", () => {
	for (const [event, row] of TABLE)
		for (const [i, from] of STATES.entries()) {
			const to = row[i] ?? null;
			test(`${JSON.stringify(from)} + ${JSON.stringify(event)}`, () => {
				expect(hostTransition(from, event)).toEqual(to);
			});
		}

	test("clients see one status for each state", () => {
		const shown = { state: "retrying", ...failure } as const;
		expect(STATES.map(hostStatus)).toEqual([
			{ state: "off" },
			{ state: "starting", mode: "remote" },
			shown,
			{ state: "serving", url: URL, hosts: [] },
			{ state: "error", error: "boom", mode: "local" },
			shown,
			shown,
			{ state: "off" },
		]);
	});
});
