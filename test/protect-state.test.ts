import { expect, test } from "bun:test";
import {
	type PurgeEvent,
	type PurgePhase,
	purgeTransition,
} from "../src/service/protect-state.ts";

const PHASES: PurgePhase[] = ["waiting", "lingering", "closed", "done"];
const no = null;

// One column for each phase, in the order of PHASES.
const TABLE: [PurgeEvent, (PurgePhase | null)[]][] = [
	[{ type: "disconnected" }, ["closed", no, no, no]],
	[{ type: "timeout" }, ["lingering", no, no, no]],
	[{ type: "daemon-start" }, ["lingering", "lingering", "closed", no]],
	[{ type: "purged", processAlive: true }, [no, "lingering", "done", no]],
	[{ type: "purged", processAlive: false }, [no, "closed", "done", no]],
];

for (const [event, row] of TABLE)
	test(`session purge + ${JSON.stringify(event)}`, () => {
		for (const [i, phase] of PHASES.entries())
			expect(purgeTransition(phase, event)).toBe(row[i] ?? null);
	});
