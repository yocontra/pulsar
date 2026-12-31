import { describe, expect, test } from "bun:test";
import {
	type MergeEvent,
	type MergeState,
	mergeTransition,
} from "../src/git-merge-state.ts";

const EVENTS: MergeEvent[] = [
	{ type: "no-pr" },
	{ type: "pr-open", prNumber: 5 },
	{ type: "pr-draft" },
	{ type: "pr-merged", prNumber: 5, hasHead: true },
	{ type: "pr-merged", prNumber: 5, hasHead: false },
	{ type: "pr-closed" },
	{ type: "mr-found", prNumber: 7 },
	{ type: "no-mr" },
	{ type: "remote-merged" },
	{ type: "local-merged", switched: true },
];

const noPr: MergeState = { step: "no-pr" };
const gh: MergeState = { step: "merging", via: "gh", prNumber: 5 };
const glab: MergeState = { step: "merging", via: "glab", prNumber: 7 };
const local: MergeState = { step: "merging", via: "local" };
const ghDone: MergeState = { step: "merged", via: "gh", prNumber: 5 };
const glabDone: MergeState = { step: "merged", via: "glab", prNumber: 7 };
const localDone: MergeState = { step: "merged", via: "local", switched: true };
const no = null;

/** One column for each event, in the order of EVENTS. */
const TABLE: [MergeState, (MergeState | null)[]][] = [
	[{ step: "checked" }, [noPr, gh, no, ghDone, noPr, noPr, no, no, no, no]],
	[noPr, [no, no, no, no, no, no, glab, local, no, no]],
	[gh, [no, no, no, no, no, no, no, no, ghDone, no]],
	[glab, [no, no, no, no, no, no, no, no, glabDone, no]],
	[local, [no, no, no, no, no, no, no, no, no, localDone]],
	[ghDone, [no, no, no, no, no, no, no, no, no, no]],
	[glabDone, [no, no, no, no, no, no, no, no, no, no]],
	[localDone, [no, no, no, no, no, no, no, no, no, no]],
];

describe("branch merge", () => {
	for (const [from, row] of TABLE)
		for (const [i, event] of EVENTS.entries()) {
			const to = row[i] ?? null;
			test(`${JSON.stringify(from)} + ${JSON.stringify(event)}`, () => {
				expect(mergeTransition(from, event)).toEqual(to);
			});
		}
});
