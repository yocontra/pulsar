import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LimitState } from "../src/api/types.ts";
import { queryClient } from "../src/data/hooks.ts";
import LimitNudge from "../src/features/handoff/LimitNudge.tsx";
import LimitChip from "../src/features/limits/LimitChip.tsx";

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

describe("limit nudge & chip", () => {
	test("shows handoff when reached & idle, hides when busy/unreached/reset, gates chip nudge", () => {
		const h = render([limit({})], false);
		expect(h).toMatch(
			/data-testid="limit-nudge"[\s\S]*reached its weekly limit[\s\S]*Limit reached · Hand off/,
		);
		expect(render([limit({})], false, true)).toContain(">Hand off<");
		expect(render([limit({})], true)).toBe("");
		expect(render([limit({ reached: false, usedPercent: 99 })], false)).toBe(
			"",
		);
		expect(render([limit({ resetsAt: Date.now() - 1000 })], false)).toBe("");

		queryClient.setQueryData(["agentUsage", id], { limits: [limit({})] });
		const on = renderToStaticMarkup(
			<LimitChip agentId={id} mobile={false} handoff />,
		);
		const off = renderToStaticMarkup(
			<LimitChip agentId={id} mobile={false} handoff={false} />,
		);
		expect(on).toMatch(
			/data-testid="limit-chip"[\s\S]*data-testid="limit-nudge"/,
		);
		expect(off).toContain('data-testid="limit-chip"');
		expect(off).not.toContain("limit-nudge");
	});
});
