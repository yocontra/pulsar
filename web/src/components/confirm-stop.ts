import type { AgentRow, SubagentRow } from "../api/types.ts";
import { actionsRequest, showActions } from "../lib/actions.ts";
import { apiErrorText } from "../lib/api-error.ts";
import { stopResultText } from "../lib/format.ts";
import { showToast } from "../lib/store.ts";

/** Stops the turn and shows the result. Never throws. */
export async function runStop(a: AgentRow | SubagentRow) {
	try {
		const { stopAgentTurn } = await import("../data/index.ts");
		const r = await stopAgentTurn(a);
		showToast(
			stopResultText(a.name, r),
			r.result === "unsupported" ? "warn" : "ok",
		);
	} catch (e) {
		showToast(apiErrorText(e, `stop ${a.name}`), "warn");
	}
}

export function stopAgent(a: AgentRow | SubagentRow) {
	showToast(`Stopping ${a.name}'s turn…`, "ok", 0);
	return runStop(a);
}

export async function confirmStop(
	a: AgentRow | SubagentRow,
	signal?: AbortSignal,
) {
	if (signal?.aborted) return;
	const closed = showActions({
		header: `Stop ${a.name}'s turn?`,
		subHeader: "Stop the current turn and keep the session open.",
		buttons: [
			{
				text: "Stop this turn",
				role: "destructive",
				handler: () => {
					if (!signal?.aborted) void stopAgent(a);
				},
			},
			{ text: "Cancel", role: "cancel" as const },
		],
	});
	const dismiss = actionsRequest.peek()?.done;
	if (dismiss) signal?.addEventListener("abort", dismiss, { once: true });
	try {
		await closed;
	} finally {
		if (dismiss) signal?.removeEventListener("abort", dismiss);
	}
}
