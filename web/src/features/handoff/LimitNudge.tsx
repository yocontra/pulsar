import { ArrowRightLeftIcon } from "lucide-react";
import { harnessName } from "../../ds/index.ts";
import { openHandoff } from "../../session/handoff.ts";
import { useAgentUsage } from "../../usage/data.ts";
import { blockingLimit, resetText } from "../limits/text.ts";
import "../limits/limits.css";

export default function LimitNudge({
	agentId,
	busy,
	mobile = false,
}: {
	agentId: string;
	busy: boolean;
	mobile?: boolean;
}) {
	const usage = useAgentUsage(agentId, !busy);
	const limit = busy ? null : blockingLimit(usage.data?.limits ?? []);
	if (!limit) return null;
	const reset = resetText(limit.resetsAt);
	return (
		<button
			type="button"
			className={mobile ? "limit-chip is-phone" : "limit-chip"}
			data-level="reached"
			data-testid="limit-nudge"
			title={`${harnessName(limit.harness)} reached its ${limit.label.toLowerCase()} limit${reset ? ` · ${reset}` : ""}. Hand the work to another agent.`}
			onClick={() => openHandoff(agentId)}
		>
			<ArrowRightLeftIcon aria-hidden="true" />
			<span>{mobile ? "Hand off" : "Limit reached · Hand off"}</span>
		</button>
	);
}
