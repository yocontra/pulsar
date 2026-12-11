import { useEffect, useState } from "react";
import { api, ProveCancelled } from "../api/client.ts";
import type { AgentModes, AgentRow } from "../api/types.ts";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import { toast } from "../lib/toast.ts";

type Proposal = NonNullable<AgentModes["codexPlan"]>;

/** Reload after a turn, mode change, or native prompt comes and goes. */
export function useCodexPlan(
	agent: AgentRow | null,
	lastEventId: string | undefined,
	hasPrompt: boolean,
) {
	const id =
		agent?.harness === "codex" &&
		!agent.archived &&
		agent.state !== "busy" &&
		!hasPrompt
			? agent.id
			: null;
	const revision = agent?.capabilities?.controlsRevision;
	const status = agent?.status;
	const key = JSON.stringify([id, revision, status, lastEventId]);
	const [found, setFound] = useState<{
		key: string;
		proposal: Proposal;
	} | null>(null);
	useEffect(() => {
		if (!id) return;
		const request = new AbortController();
		void api.modes(id, request.signal).then(
			({ codexPlan }) => {
				if (!request.signal.aborted)
					setFound(codexPlan ? { key, proposal: codexPlan } : null);
			},
			() => {
				if (!request.signal.aborted) setFound(null);
			},
		);
		return () => request.abort();
	}, [id, key]);
	return id && found?.key === key ? found.proposal : null;
}

export function CodexPlan({
	agentId,
	plan,
	showProposal,
}: {
	agentId: string;
	plan: Proposal;
	showProposal: boolean;
}) {
	const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
	async function implement() {
		if (state !== "idle") return;
		setState("sending");
		try {
			const result = await api.implementCodexPlan(agentId, plan.id);
			if (result.result === "ok") {
				setState("sent");
				void toast("Implementation requested", { tone: "success" });
				return;
			}
			void toast("Could not start implementation", {
				tone: "error",
				description: result.detail,
			});
		} catch (err) {
			if (!(err instanceof ProveCancelled))
				void toast("Could not start implementation", {
					tone: "error",
					description: err instanceof Error ? err.message : undefined,
				});
		}
		setState("idle");
	}
	if (state === "sent" && !showProposal) return null;
	return (
		<section
			className="grid gap-2 justify-items-start my-2 px-3.5 py-3 border border-input rounded-[var(--ds-radius-lg)] bg-card shadow-(--ds-shadow-xs)"
			aria-label="Codex plan proposal"
		>
			{showProposal && <MessageResponse>{plan.text}</MessageResponse>}
			{state !== "sent" && (
				<>
					<p className="muted">
						Codex starts a new turn in this thread. The terminal plan picker may
						stay open.
					</p>
					<button
						type="button"
						className="d-btn primary"
						disabled={state === "sending"}
						onClick={() => void implement()}
					>
						{state === "sending" ? "Starting…" : "Implement in this thread"}
					</button>
				</>
			)}
		</section>
	);
}
