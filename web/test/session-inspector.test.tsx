import "./window-shim.ts";
import { expect, test } from "bun:test";
import { queryClient } from "../src/data/runtime.ts";
import SessionInspector from "../src/session/SessionInspector.tsx";
import { html, makeAgentRow, makeTranscriptEvent, text } from "./helpers.tsx";

test("the context meter shows the context that the agent reports", () => {
	const agent = makeAgentRow("a1");
	const shown = (context: unknown) => {
		queryClient.setQueryData(["agentUsage", "a1"], { context });
		const h = html(
			<SessionInspector
				agent={agent}
				events={[makeTranscriptEvent("e1", 1, { text: "x".repeat(4000) })]}
				open
				onClose={() => {}}
			/>,
		);
		return /Context meter"[^>]*>([\s\S]*?)<\/section>/.exec(h)?.[1];
	};
	const full = shown({ used: 150_000, window: 1_000_000 })!;
	expect(text(full)).toContain("150.0k / 1.0M (15%)");
	expect(full).toContain("width:15%");
	const noWindow = shown({ used: 150_000, window: null })!;
	expect(text(noWindow)).toContain("150.0k tokens");
	expect(noWindow).not.toContain("width:");
	expect(shown(null)).toBeUndefined();
});
