/**
 * The session header's handoff offer: only for an agent that is not working
 * and whose harness limit is reached and not yet reset.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LimitState } from "../src/api/types.ts";
import { queryClient } from "../src/data/hooks.ts";
import LimitNudge from "../src/features/handoff/LimitNudge.tsx";

const id = "codex:a1";
const limit = (o: Partial<LimitState>): LimitState => ({
	harness: "codex",
	account: "codex",
	window: "m10080",
	label: "Weekly",
	usedPercent: 100,
	reached: true,
	resetsAt: null,
	at: 0,
	plan: null,
	...o,
});
const render = (limits: LimitState[], busy: boolean, mobile = false) => {
	queryClient.setQueryData(["agentUsage", id], { limits });
	return renderToStaticMarkup(
		<LimitNudge agentId={id} busy={busy} mobile={mobile} />,
	);
};

afterEach(() => queryClient.removeQueries({ queryKey: ["agentUsage", id] }));

describe("limit nudge", () => {
	test("a reached limit offers a handoff when the agent is not working", () => {
		const h = render([limit({})], false);
		expect(h).toContain('data-testid="limit-nudge"');
		expect(h).toContain("Limit reached · Hand off");
		expect(h).toContain("reached its weekly limit");
		expect(render([limit({})], false, true)).toContain(">Hand off<");
	});
	test("nothing for a working agent, a limit not reached, or one already reset", () => {
		expect(render([limit({})], true)).toBe("");
		expect(render([limit({ reached: false, usedPercent: 99 })], false)).toBe(
			"",
		);
		expect(render([limit({ resetsAt: Date.now() - 1000 })], false)).toBe("");
	});
});
