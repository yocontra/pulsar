import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentStatus } from "../src/components/ui/status.tsx";
import { heldFor, stateLabel } from "../src/lib/format.ts";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

describe("stateLabel & AgentStatus", () => {
	test("formats durations from 1m upward and omits sub-minute or missing times", () => {
		for (const since of [
			NOW,
			NOW - SEC,
			NOW - 59_999,
			NOW + 5 * SEC,
			undefined,
			null,
			0,
		])
			expect(stateLabel("Idle", since, NOW)).toBe("Idle");
		expect(stateLabel("Working", NOW, NOW)).toBe("Working");
		expect([
			stateLabel("Idle", NOW - MIN, NOW),
			stateLabel("Idle", NOW - 59 * MIN, NOW),
			stateLabel("Idle", NOW - HOUR, NOW),
			stateLabel("Idle", NOW - 5 * HOUR, NOW),
			stateLabel("Idle", NOW - 72 * HOUR, NOW),
			stateLabel("Done", NOW - 3 * MIN, NOW),
		]).toEqual([
			"Idle 1m",
			"Idle 59m",
			"Idle 1h",
			"Idle 5h",
			"Idle 3d",
			"Done 3m",
		]);
		expect([heldFor(NOW - 30 * SEC, NOW), heldFor(NOW - 2 * MIN, NOW)]).toEqual(
			[null, "2m"],
		);

		const badge = (since: number) =>
			renderToStaticMarkup(
				<AgentStatus state="idle" since={since} now={NOW} />,
			);
		expect(badge(NOW)).toContain(">Idle<");
		expect(badge(NOW)).not.toMatch(/\b0s\b/);
		expect(badge(NOW - 40 * SEC)).toContain(">Idle<");
		expect(badge(NOW - 40 * MIN)).toContain(">Idle 40m<");
		expect(
			renderToStaticMarkup(<AgentStatus state="busy" since={NOW} now={NOW} />),
		).toContain(">Working<");
	});
});
