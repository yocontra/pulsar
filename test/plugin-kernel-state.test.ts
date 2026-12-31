import { describe, expect, test } from "bun:test";
import {
	type PluginEvent,
	type PluginState,
	pluginStatus,
	pluginTransition,
} from "../src/plugins/kernel-state.ts";

const disabled: PluginState = { state: "disabled" };
const loading: PluginState = { state: "loading" };
const active: PluginState = { state: "active", startedAt: 5 };
const failed: PluginState = { state: "failed", error: "boom", failedAt: 5 };
const waiting: PluginState = {
	state: "waiting",
	requires: "base",
	failedAt: 5,
};
const no = null;

const STATES = [disabled, loading, active, failed, waiting];

/** One column for each state, in the order of STATES. */
const TABLE: [PluginEvent, (PluginState | null)[]][] = [
	[{ type: "load" }, [loading, no, no, loading, loading]],
	[{ type: "started", at: 5 }, [no, active, no, no, no]],
	[{ type: "failed", error: "boom", at: 5 }, [no, failed, no, no, no]],
	[
		{ type: "requirement-missing", requires: "base", at: 5 },
		[no, waiting, waiting, no, no],
	],
	[{ type: "stopped" }, [disabled, no, disabled, disabled, disabled]],
];

describe("plugin state", () => {
	for (const [event, row] of TABLE)
		for (const [i, from] of STATES.entries()) {
			const to = row[i] ?? null;
			test(`${from.state} + ${event.type} = ${to?.state ?? "refused"}`, () => {
				expect(pluginTransition(from, event)).toEqual(to);
			});
		}

	test("clients see a waiting plugin as failed", () => {
		expect(pluginStatus(waiting)).toEqual({
			state: "failed",
			error: 'required plugin "base" is not active',
			failedAt: 5,
		});
		expect(pluginStatus(active)).toBe(active);
	});
});
