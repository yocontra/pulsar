import { expect, test } from "bun:test";
import {
	type Failure,
	type FailureEvent,
	failureNext,
} from "../src/lib/failure-state.ts";

const offline: Failure = { kind: "offline" };
const down: Failure = { kind: "daemon-down", detail: "502" };
const missing: Failure = { kind: "offline", reload: true };
const forbidden: Failure = { kind: "forbidden", detail: "no access" };
const from = [null, offline, down, missing, forbidden];

const table: [string, FailureEvent, Failure[]][] = [
	[
		"a network error",
		{ type: "error", kind: "daemon-down", detail: "502" },
		[down, down, down, { ...down, reload: true }, forbidden],
	],
	[
		"a refusal",
		{ type: "error", kind: "forbidden", detail: "no access" },
		[forbidden, forbidden, forbidden, forbidden, forbidden],
	],
	[
		"a lost connection",
		{ type: "offline" },
		[offline, offline, down, missing, forbidden],
	],
	[
		"a missing file",
		{ type: "fileMissing" },
		[missing, missing, { ...down, reload: true }, missing, forbidden],
	],
	["an answer", { type: "recovered" }, [null, null, null, null, null]],
];

for (const [name, event, next] of table)
	test(`the app failure after ${name}`, () => {
		expect(from.map((now) => failureNext(now, event))).toEqual(next);
	});
